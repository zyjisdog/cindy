// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getUserPrompt, setUserPrompt, setUserPromptOwner, subscribeUserPrompt } from '@/lib/userPromptStore';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  setUserPromptOwner(null);
});

describe('userPromptStore conditional saves', () => {
  let release: () => void;
  beforeEach(() => {
    const gate = new Promise<void>(resolve => { release = resolve; });
    let tail = gate;
    vi.stubGlobal('navigator', { locks: { request: (_key: string, write: () => unknown) => {
      const result = tail.then(write);
      tail = result.then(() => {}, () => {});
      return result;
    } } });
    setUserPromptOwner('owner-a');
  });

  it('checks the stored value inside the write lock', async () => {
    const first = setUserPrompt('first', '', () => true);
    const second = setUserPrompt('second', '', () => true);
    release();
    await expect(first).resolves.toBe('saved');
    await expect(second).resolves.toBe('conflict');
    expect(getUserPrompt()).toBe('first');
  });

  it('does not write when the request expires while waiting', async () => {
    let active = true;
    const save = setUserPrompt('new', '', () => active);
    active = false;
    release();
    await expect(save).rejects.toThrow('USER_PROMPT_REQUEST_EXPIRED');
    expect(getUserPrompt()).toBe('');
  });

  it('does not write into another account after a switch', async () => {
    const save = setUserPrompt('new', '', () => true);
    setUserPromptOwner('owner-b');
    release();
    await expect(save).rejects.toThrow('USER_PROMPT_REQUEST_EXPIRED');
    expect(localStorage.getItem('userPrompt.value.owner-a')).toBeNull();
    expect(localStorage.getItem('userPrompt.value.owner-b')).toBeNull();
  });

  it('propagates persistence failure without notifying subscribers', async () => {
    const subscriber = vi.fn();
    const unsubscribe = subscribeUserPrompt(subscriber);
    try {
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage failure'); });
      const save = setUserPrompt('new', '', () => true);
      release();
      await expect(save).rejects.toThrow('storage failure');
      expect(subscriber).not.toHaveBeenCalled();
    } finally { unsubscribe(); }
  });
});

describe('userPromptStore legacy migration', () => {
  it('imports the legacy prompt into the first owner namespace', () => {
    localStorage.setItem('userPrompt.value', 'legacy prompt');

    setUserPromptOwner('owner-a');

    expect(getUserPrompt()).toBe('legacy prompt');
    expect(localStorage.getItem('userPrompt.value.owner-a')).toBe('legacy prompt');
    expect(localStorage.getItem('userPrompt.value')).toBeNull();
  });

  it('does not overwrite an existing owner prompt', () => {
    localStorage.setItem('userPrompt.value', 'legacy prompt');
    localStorage.setItem('userPrompt.value.owner-a', 'owner prompt');

    setUserPromptOwner('owner-a');

    expect(getUserPrompt()).toBe('owner prompt');
    expect(localStorage.getItem('userPrompt.value')).toBe('legacy prompt');
  });
});

describe('userPromptStore mutation notify', () => {
  const mutated = vi.fn(async () => ({ requested: 0, deferred: 0, failed: 0 }));

  beforeEach(() => {
    mutated.mockClear();
    vi.stubGlobal('navigator', { locks: { request: (_key: string, write: () => unknown) => Promise.resolve().then(write) } });
    (window as { electronAPI?: unknown }).electronAPI = {
      userPromptRuntime: { mutated },
    };
  });

  afterEach(() => {
    delete (window as { electronAPI?: unknown }).electronAPI;
  });

  it('notifies the host runtime bridge when the value changes', async () => {
    await setUserPrompt('fresh instructions', '', () => true);
    expect(mutated).toHaveBeenCalledTimes(1);
  });

  it('skips the notify when saving an identical value', async () => {
    await setUserPrompt('fresh instructions', '', () => true);
    mutated.mockClear();

    await setUserPrompt('fresh instructions', 'fresh instructions', () => true);

    expect(mutated).not.toHaveBeenCalled();
  });

  it('skips the notify when the write fails', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    try {
      await expect(setUserPrompt('fresh instructions', '', () => true)).rejects.toThrow('quota');
      expect(mutated).not.toHaveBeenCalled();
    } finally {
      setItem.mockRestore();
    }
  });

  it('does not throw when the host bridge is missing', async () => {
    delete (window as { electronAPI?: unknown }).electronAPI;
    await expect(setUserPrompt('fresh instructions', '', () => true)).resolves.toBe('saved');
  });
});
