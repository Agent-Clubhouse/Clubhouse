import { afterEach, describe, expect, it } from 'vitest';
import {
  _resetDiagSinkForTests, getDiagSink, onDiagSinkChange, setDiagSink, type DiagSink,
} from './diag-sink';

function makeSink(): DiagSink {
  return { writeDiag() {}, noteDiagDropped() {}, async flush() {} };
}

afterEach(_resetDiagSinkForTests);

describe('diagnostic sink', () => {
  it('starts empty and stays silent when set to null again', () => {
    expect(getDiagSink()).toBeNull();
    let calls = 0;
    onDiagSinkChange(() => { calls++; });
    setDiagSink(null);
    expect(calls).toBe(0);
  });

  it('publishes each new reference before notifying listeners, including removal', () => {
    const first = makeSink();
    const second = { ...first };
    const observed: (DiagSink | null)[] = [];
    onDiagSinkChange(() => observed.push(getDiagSink()));

    setDiagSink(first);
    expect(getDiagSink()).toBe(first);
    setDiagSink(first);
    expect(observed).toHaveLength(1);
    setDiagSink(second);
    expect(getDiagSink()).toBe(second);
    setDiagSink(null);
    expect(getDiagSink()).toBeNull();
    expect(observed).toHaveLength(3);
    expect(observed[0]).toBe(first);
    expect(observed[1]).toBe(second);
    expect(observed[2]).toBeNull();
  });

  it('unsubscribes one listener without interrupting the others', () => {
    const calls: string[] = [];
    const stop = onDiagSinkChange(() => calls.push('first'));
    onDiagSinkChange(() => calls.push('second'));
    setDiagSink(makeSink());
    expect(calls).toEqual(['first', 'second']);
    stop();
    setDiagSink(null);
    expect(calls).toEqual(['first', 'second', 'second']);
  });

  it('honors an unsubscribe during notification and continues past a throwing listener', () => {
    const calls: string[] = [];
    onDiagSinkChange(() => {
      stopNext();
      throw new Error('listener failed');
    });
    const stopNext = onDiagSinkChange(() => calls.push('unsubscribed'));
    onDiagSinkChange(() => calls.push('last'));
    setDiagSink(makeSink());
    expect(calls).toEqual(['last']);
  });

  it('resets the sink and discards old subscriptions without sending an event', () => {
    const calls: string[] = [];
    setDiagSink(makeSink());
    onDiagSinkChange(() => calls.push('old'));
    _resetDiagSinkForTests();
    expect(getDiagSink()).toBeNull();
    onDiagSinkChange(() => calls.push('new'));
    setDiagSink(makeSink());
    expect(calls).toEqual(['new']);
  });
});
