import { describe, expect, it } from 'vitest';
import {
  defaultProviderProfiles,
  readProviderProfiles,
  upsertProviderProfile,
  type ProviderProfile,
} from '../src/providerProfiles';

describe('provider profile persistence', () => {
  it('falls back to synthetic profiles when stored data is unavailable', () => {
    expect(readProviderProfiles(null)).toEqual(defaultProviderProfiles);
    expect(readProviderProfiles('{broken')).toEqual(defaultProviderProfiles);
  });

  it('updates one profile without storing an API key', () => {
    const profile = {
      ...defaultProviderProfiles[0],
      modelId: 'replacement-model',
      apiKey: 'must-not-persist',
    } as ProviderProfile & { apiKey: string };

    const updated = upsertProviderProfile(defaultProviderProfiles, profile);

    expect(updated[0].modelId).toBe('replacement-model');
    expect(updated[0]).not.toHaveProperty('apiKey');
    expect(updated[1]).toEqual(defaultProviderProfiles[1]);
  });

  it('drops secret-shaped extra fields from imported profile metadata', () => {
    const stored = JSON.stringify([{ ...defaultProviderProfiles[0], apiKey: 'must-not-persist' }]);
    expect(readProviderProfiles(stored)[0]).not.toHaveProperty('apiKey');
  });

  it('keeps a chosen reasoning effort and rejects a malformed one', () => {
    const profile = { ...defaultProviderProfiles[0], reasoningEffort: 'high' };
    expect(readProviderProfiles(JSON.stringify([profile]))).toEqual([profile]);
    expect(upsertProviderProfile([], profile)).toEqual([profile]);
    expect(upsertProviderProfile([], defaultProviderProfiles[0])[0]).not.toHaveProperty('reasoningEffort');
    expect(readProviderProfiles(JSON.stringify([{ ...profile, reasoningEffort: 3 }]))).toEqual(defaultProviderProfiles);
  });

  it.each([
    { maxContext: 1.5 },
    { maxOutput: 0 },
    { maxOutput: Number.MAX_SAFE_INTEGER + 1 },
    { maxContext: '128000' },
  ])('rejects unsafe persisted token limits: %o', (override) => {
    const stored = JSON.stringify([{ ...defaultProviderProfiles[0], ...override }]);
    expect(readProviderProfiles(stored)).toEqual(defaultProviderProfiles);
  });

  it('preserves model limits beyond the former application caps', () => {
    const profile = { ...defaultProviderProfiles[0], maxContext: 20_000_000, maxOutput: 2_000_000 };
    expect(readProviderProfiles(JSON.stringify([profile]))).toEqual([profile]);
  });
});
