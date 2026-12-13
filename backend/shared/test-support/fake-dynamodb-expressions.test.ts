import { describe, expect, it } from 'vite-plus/test';
import { applyUpdate, meetsCondition } from './fake-dynamodb-expressions';

// The fakes of the handler tests stand on this reader: if it let a condition pass wrongly, no race test would mean anything.

const names = { '#count': 'count', '#key': 'key' };

describe('the fake reads a condition as DynamoDB does', () => {
  const counter = 'attribute_not_exists(#count) OR #count <= :room';

  it.each([
    ['no row yet', undefined, true],
    ['a row with no count', { key: 'a' }, true],
    ['room left: the count is the room', { count: 3 }, true],
    ['no room: the count is over the room', { count: 4 }, false],
  ])('a counter with %s', (_name, item, expected) => {
    expect(meetsCondition(counter, item, { names, values: { ':room': 3 } })).toBe(expected);
  });

  it('writes a claim row only if it is absent', () => {
    const claim = 'attribute_not_exists(#key)';

    expect(meetsCondition(claim, undefined, { names })).toBe(true);
    expect(meetsCondition(claim, { key: 'x' }, { names })).toBe(false);
  });

  it('gives a back-a-unit write its floor', () => {
    const back = '#count >= :amount';

    expect(meetsCondition(back, { count: 1 }, { names, values: { ':amount': 1 } })).toBe(true);
    expect(meetsCondition(back, { count: 0 }, { names, values: { ':amount': 1 } })).toBe(false);
    // a missing attribute is never greater than anything
    expect(meetsCondition(back, undefined, { names, values: { ':amount': 1 } })).toBe(false);
  });

  it.each([
    ['equal text', 'a = :v', { a: 'x' }, 'x', true],
    ['different text', 'a = :v', { a: 'x' }, 'y', false],
    ['text before text', 'a < :v', { a: '2026-01-01' }, '2026-01-02', true],
    ['a missing attribute is not equal', 'a = :v', {}, 'x', false],
    ['a missing attribute is different', 'a <> :v', {}, 'x', true],
    ['a text against a number never orders', 'a < :v', { a: 'x' }, 1, false],
  ])('compares: %s', (_name, expression, item, value, expected) => {
    expect(meetsCondition(expression, item, { values: { ':v': value } })).toBe(expected);
  });

  it('reads brackets, AND, OR and NOT in their order', () => {
    const item = { a: 1, b: 2 };
    const values = { ':one': 1, ':two': 2, ':three': 3 };

    expect(meetsCondition('a = :one AND b = :two', item, { values })).toBe(true);
    expect(meetsCondition('a = :three OR b = :two AND a = :three', item, { values })).toBe(false);
    expect(meetsCondition('(a = :three OR b = :two) AND a = :one', item, { values })).toBe(true);
    expect(meetsCondition('NOT a = :three', item, { values })).toBe(true);
  });

  it('refuses an expression it cannot read, so a fake never passes what it did not understand', () => {
    expect(() => meetsCondition('a ~ :v', { a: 1 }, { values: { ':v': 1 } })).toThrow();
    expect(() => meetsCondition('a = :missing', { a: 1 }, { values: {} })).toThrow();
    expect(() => meetsCondition('#nope = :v', { a: 1 }, { values: { ':v': 1 } })).toThrow();
  });
});

describe('the fake applies an update as DynamoDB does', () => {
  it('adds to a counter that is not there yet and sets the expiry', () => {
    const next = applyUpdate('ADD #count :amount SET expires_at = :expires', undefined, {
      names,
      values: { ':amount': 2, ':expires': 9 },
    });

    expect(next).toEqual({ count: 2, expires_at: 9 });
  });

  it('adds to a counter that is there, and gives a unit back with a negative amount', () => {
    const old = { count: 4, expires_at: 1 };

    expect(applyUpdate('ADD #count :back', old, { names, values: { ':back': -1 } })).toEqual({
      count: 3,
      expires_at: 1,
    });
    expect(old).toEqual({ count: 4, expires_at: 1 });
  });

  it('sets, removes and reads every value from the old item', () => {
    const next = applyUpdate(
      'SET spot_status = :done, reviewed_at = :now REMOVE moderation_claimed_at, gone',
      { spot_status: 'in_moderation', moderation_claimed_at: 'x', gone: 1 },
      { values: { ':done': 'awaiting_admin', ':now': 'T' } }
    );

    expect(next).toEqual({ spot_status: 'awaiting_admin', reviewed_at: 'T' });
  });

  it('keeps what is there with if_not_exists and adds with a sum', () => {
    const next = applyUpdate(
      'SET a = if_not_exists(a, :zero) + :one, b = if_not_exists(b, :zero)',
      { a: 5 },
      { values: { ':zero': 0, ':one': 1 } }
    );

    expect(next).toEqual({ a: 6, b: 0 });
  });

  it('refuses an update it cannot read', () => {
    expect(() => applyUpdate('DELETE a :v', {}, { values: { ':v': 1 } })).toThrow();
    expect(() => applyUpdate('SET a ~ :v', {}, { values: { ':v': 1 } })).toThrow();
  });
});
