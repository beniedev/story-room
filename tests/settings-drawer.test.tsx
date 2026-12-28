// @vitest-environment jsdom

import { act, createRef, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { SettingsDrawer } from '../src/components/SettingsDrawer';
import type { ProviderProfile } from '../src/providerProfiles';

const profiles: ProviderProfile[] = ['one', 'two'].map((id) => ({
  id: `profile-${id}`, name: `Synthetic ${id}`, kind: 'openai-compatible',
  baseUrl: 'https://provider.example/v1', modelId: `model-${id}`,
  maxContext: 128000, maxOutput: 8192,
}));

const renderSettings = async (overrides: Partial<ComponentProps<typeof SettingsDrawer>> = {}) => {
  const props: ComponentProps<typeof SettingsDrawer> = {
    dialogRef: createRef<HTMLDialogElement>(), theme: 'paper', onThemeChange: vi.fn(),
    manuscriptFontFamily: 'sans', onManuscriptFontFamilyChange: vi.fn(),
    manuscriptFontSize: 16, onManuscriptFontSizeChange: vi.fn(), streamingOutput: true,
    onStreamingOutputChange: vi.fn(), providerProfiles: profiles, activeProviderProfileId: profiles[0]!.id,
    onSelectProviderProfile: vi.fn(), onSaveProviderProfile: vi.fn(async (profile) => profile),
    onTestProviderProfile: vi.fn(async () => ({ ok: true as const, modelId: 'model-one' })),
    onDetectReasoningEfforts: vi.fn(async () => ({})),
    providerRuntime: 'device', onLoadStorageLocation: vi.fn(async () => ({ location: 'Synthetic local storage' })),
    onClose: vi.fn(), ...overrides,
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(<SettingsDrawer {...props} />));
  await act(async () => props.dialogRef.current!.showModal());
  return { props, container, root };
};

const setInput = async (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => { setter.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
};
const selectProfile = async (container: HTMLElement, id: string) => {
  const select = container.querySelector('#provider-profile-select');
  if (!(select instanceof HTMLSelectElement)) throw new Error('Missing profile select.');
  await act(async () => { select.value = id; select.dispatchEvent(new Event('change', { bubbles: true })); });
};
const selectEffort = async (container: HTMLElement, value: string) => {
  const select = container.querySelector('#provider-reasoning-effort');
  if (!(select instanceof HTMLSelectElement)) throw new Error('Missing effort select.');
  await act(async () => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); });
};
const selectValue = (container: HTMLElement, selector: string) => {
  const select = container.querySelector(selector);
  if (!(select instanceof HTMLSelectElement)) throw new Error(`Missing select ${selector}.`);
  return select.value;
};
const submit = async (container: HTMLElement) => {
  await act(async () => container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
};

beforeAll(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value(this: HTMLDialogElement) {
    this.open = false; this.dispatchEvent(new Event('close'));
  } });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); document.body.innerHTML = ''; });

describe('settings drawer session lifecycle', () => {
  it.each(['button', 'select'])('starts a blank profile via %s and saves it under a new id', async (via) => {
    const { props, container, root } = await renderSettings({ providerRuntime: 'host' });
    try {
      if (via === 'button') await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="新建连接方案"]')!.click());
      else await selectProfile(container, '');
      expect(selectValue(container, '#provider-profile-select')).toBe('');
      expect(container.querySelector<HTMLInputElement>('#provider-profile-name')?.value).toBe('');
      await setInput(container.querySelector<HTMLInputElement>('#provider-profile-name')!, 'Synthetic three');
      await setInput(container.querySelector<HTMLInputElement>('#provider-base-url')!, 'https://provider.example/v1');
      await setInput(container.querySelector<HTMLInputElement>('#provider-model-id')!, 'model-three');
      await setInput(container.querySelector<HTMLInputElement>('#provider-api-key')!, 'synthetic-key');
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="测试连接"]')!.click());
      expect(vi.mocked(props.onTestProviderProfile).mock.calls[0]![0].id).toMatch(/^provider-/);
      await submit(container);
      const saved = vi.mocked(props.onSaveProviderProfile).mock.calls[0]![0];
      expect(profiles.map(({ id }) => id)).not.toContain(saved.id);
      expect(saved).toMatchObject({ name: 'Synthetic three', modelId: 'model-three' });
    } finally { await act(async () => root.unmount()); }
  });

  it('narrows reasoning efforts after a test and saves the chosen level', async () => {
    const onDetectReasoningEfforts = vi.fn(async () => ({ reasoningEfforts: ['low', 'medium', 'high'] }));
    const { props, container, root } = await renderSettings({ providerRuntime: 'host', onDetectReasoningEfforts });
    const options = () => [...container.querySelectorAll('#provider-reasoning-effort option')].map((option) => option.getAttribute('value'));
    try {
      expect(options()).toEqual(['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
      await selectEffort(container, 'xhigh');
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="测试连接"]')!.click());
      expect(options()).toEqual(['', 'low', 'medium', 'high', 'xhigh']);
      expect(container.querySelector('#provider-reasoning-effort-note')?.textContent).toContain('xhigh');
      await selectEffort(container, 'medium');
      expect(options()).toEqual(['', 'low', 'medium', 'high']);
      await submit(container);
      expect(props.onSaveProviderProfile).toHaveBeenLastCalledWith({ ...profiles[0], reasoningEffort: 'medium' }, undefined);
      await selectEffort(container, '');
      await submit(container);
      expect(vi.mocked(props.onSaveProviderProfile).mock.lastCall![0].reasoningEffort).toBeUndefined();
      await setInput(container.querySelector<HTMLInputElement>('#provider-model-id')!, 'another-model');
      expect(options()).toEqual(['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    } finally { await act(async () => root.unmount()); }
  });

  it('uses listed efforts without probing and keeps a successful test when probing fails', async () => {
    const onTestProviderProfile = vi.fn<ComponentProps<typeof SettingsDrawer>['onTestProviderProfile']>()
      .mockResolvedValueOnce({ ok: true, modelId: 'model-one', reasoningEfforts: ['low', 'max'] })
      .mockResolvedValueOnce({ ok: true, modelId: 'model-one' });
    const onDetectReasoningEfforts = vi.fn(async () => { throw new Error('synthetic probe failure'); });
    const { container, root } = await renderSettings({ providerRuntime: 'host', onTestProviderProfile, onDetectReasoningEfforts });
    const options = () => [...container.querySelectorAll('#provider-reasoning-effort option')].map((option) => option.getAttribute('value'));
    const test = () => act(async () => container.querySelector<HTMLButtonElement>('[aria-label="测试连接"]')!.click());
    try {
      await test();
      expect(options()).toEqual(['', 'low', 'max']);
      expect(onDetectReasoningEfforts).not.toHaveBeenCalled();
      await test();
      expect(onDetectReasoningEfforts).toHaveBeenCalledOnce();
      expect(options()).toHaveLength(7);
      expect(container.querySelector('.provider-save-status')?.getAttribute('data-state')).toBe('success');
    } finally { await act(async () => root.unmount()); }
  });

  it('adopts the current profile when profiles load after mount', async () => {
    const { props, container, root } = await renderSettings({ providerProfiles: [] });
    try {
      expect(container.querySelector<HTMLInputElement>('#provider-profile-name')?.value).toBe('');
      await act(async () => root.render(<SettingsDrawer {...props} providerProfiles={profiles} />));
      expect(container.querySelector<HTMLInputElement>('#provider-profile-name')?.value).toBe(profiles[0]!.name);
    } finally { await act(async () => root.unmount()); }
  });

  it('keeps device keys per profile while mounted and clears them after unmount without browser storage writes', async () => {
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { props, container, root } = await renderSettings();
    try {
      await setInput(container.querySelector<HTMLInputElement>('#provider-api-key')!, 'synthetic-device-key');
      await submit(container);
      expect(props.onSaveProviderProfile).toHaveBeenCalledWith(profiles[0], 'synthetic-device-key');
      await selectProfile(container, profiles[1]!.id);
      expect(container.querySelector<HTMLInputElement>('#provider-api-key')?.value).toBe('');
      await selectProfile(container, profiles[0]!.id);
      expect(container.querySelector<HTMLInputElement>('#provider-api-key')?.value).toBe('synthetic-device-key');
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="测试连接"]')!.click());
      expect(props.onTestProviderProfile).toHaveBeenCalledWith(profiles[0], 'synthetic-device-key');
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="关闭设置"]')!.click());
      expect(props.dialogRef.current?.open).toBe(false);
      await act(async () => props.dialogRef.current!.showModal());
      expect(container.querySelector<HTMLInputElement>('#provider-api-key')?.value).toBe('synthetic-device-key');
      expect(writes).not.toHaveBeenCalled();
    } finally { await act(async () => root.unmount()); }
    const remounted = await renderSettings();
    try { expect(remounted.container.querySelector<HTMLInputElement>('#provider-api-key')?.value).toBe(''); }
    finally { await act(async () => remounted.root.unmount()); }
  });

  it('clears a host key only after successful save and blocks duplicate save/test calls while pending', async () => {
    let complete: (profile: ProviderProfile) => void = () => undefined;
    const onSaveProviderProfile = vi.fn(() => new Promise<ProviderProfile>((resolve) => { complete = resolve; }));
    const { props, container, root } = await renderSettings({ providerRuntime: 'host', onSaveProviderProfile });
    try {
      await setInput(container.querySelector<HTMLInputElement>('#provider-api-key')!, 'synthetic-host-key');
      await submit(container);
      await submit(container);
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="测试连接"]')!.click());
      expect(onSaveProviderProfile).toHaveBeenCalledTimes(1);
      expect(props.onTestProviderProfile).not.toHaveBeenCalled();
      expect(container.querySelector<HTMLInputElement>('#provider-api-key')?.value).toBe('synthetic-host-key');
      await act(async () => complete(profiles[0]!));
      expect(container.querySelector<HTMLInputElement>('#provider-api-key')?.value).toBe('');
      expect(container.querySelector('.provider-save-status')?.textContent).toContain('已保存到本机私有配置');
      await selectProfile(container, profiles[1]!.id);
      await selectProfile(container, profiles[0]!.id);
      expect(container.querySelector<HTMLInputElement>('#provider-api-key')?.value).toBe('');
    } finally { await act(async () => root.unmount()); }
  });

  it('retains failed provider drafts through prop updates and canceled dismissal without saving or switching', async () => {
    const onSaveProviderProfile = vi.fn(async () => { throw new Error('synthetic provider failure'); });
    const { props, container, root } = await renderSettings({ onSaveProviderProfile });
    try {
      await setInput(container.querySelector<HTMLInputElement>('#provider-profile-name')!, 'Unsaved synthetic name');
      await setInput(container.querySelector<HTMLInputElement>('#provider-api-key')!, 'synthetic-unsaved-key');
      await submit(container);
      expect(container.querySelector('.provider-save-status')?.textContent).toContain('synthetic provider failure');
      await act(async () => root.render(<SettingsDrawer {...props} providerProfiles={[{ ...profiles[0]!, name: 'External name' }, profiles[1]!]} />));
      expect(container.querySelector<HTMLInputElement>('#provider-profile-name')?.value).toBe('Unsaved synthetic name');
      expect(container.querySelector<HTMLInputElement>('#provider-api-key')?.value).toBe('synthetic-unsaved-key');
      await act(async () => props.dialogRef.current!.dispatchEvent(new Event('cancel', { cancelable: true })));
      const confirmation = container.querySelector<HTMLDialogElement>('.confirm-dialog')!;
      expect(confirmation.open).toBe(true);
      expect(props.dialogRef.current?.open).toBe(true);
      await act(async () => confirmation.querySelector<HTMLButtonElement>('.quiet-action')!.click());
      expect(confirmation.open).toBe(false);
      expect(container.querySelector<HTMLInputElement>('#provider-api-key')?.value).toBe('synthetic-unsaved-key');
      expect(props.dialogRef.current?.open).toBe(true);
      // The existing nested close bubbles to the drawer's focus-restoration callback.
      expect(props.onClose).toHaveBeenCalledOnce();
      expect(props.onSelectProviderProfile).not.toHaveBeenCalled();
      expect(onSaveProviderProfile).toHaveBeenCalledTimes(1);
    } finally { await act(async () => root.unmount()); }
  });

  it('restores the baseline before delayed discard success applies the selected profile', async () => {
    vi.useFakeTimers();
    const { props, container, root } = await renderSettings();
    try {
      await setInput(container.querySelector<HTMLInputElement>('#provider-profile-name')!, 'Unsaved synthetic name');
      await setInput(container.querySelector<HTMLInputElement>('#provider-api-key')!, 'synthetic-unsaved-key');
      await selectProfile(container, profiles[1]!.id);
      const confirmation = container.querySelector<HTMLDialogElement>('.confirm-dialog')!;
      expect(props.onSelectProviderProfile).not.toHaveBeenCalled();
      await act(async () => confirmation.querySelector<HTMLButtonElement>('.danger-action')!.click());
      expect(confirmation.textContent).toContain('已放弃修改');
      expect(container.querySelector<HTMLInputElement>('#provider-profile-name')?.value).toBe(profiles[0]!.name);
      expect(container.querySelector<HTMLInputElement>('#provider-api-key')?.value).toBe('');
      await act(async () => { await vi.advanceTimersByTimeAsync(4999); });
      expect(props.onSelectProviderProfile).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(props.onSelectProviderProfile).toHaveBeenCalledExactlyOnceWith(profiles[1]!.id);
      expect(confirmation.open).toBe(false);
      expect(container.querySelector<HTMLInputElement>('#provider-profile-name')?.value).toBe(profiles[1]!.name);
      expect(props.onSaveProviderProfile).not.toHaveBeenCalled();
    } finally { await act(async () => root.unmount()); }
  });

  it('routes appearance controls to their owners and displays storage lookup failure once per mount', async () => {
    const onLoadStorageLocation = vi.fn(async () => { throw new Error('synthetic location failure'); });
    const { props, container, root } = await renderSettings({ onLoadStorageLocation, manuscriptFontSize: 12 });
    try {
      expect(container.querySelector('.storage-location')?.textContent).toBe('本地地址暂时无法读取');
      expect(container.querySelector<HTMLButtonElement>('[aria-label="减小正文字号"]')?.disabled).toBe(true);
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="增大正文字号"]')!.click());
      expect(props.onManuscriptFontSizeChange).toHaveBeenCalledExactlyOnceWith(13);
      const theme = container.querySelector('#theme-select');
      const font = container.querySelector('#manuscript-font-select');
      if (!(theme instanceof HTMLSelectElement) || !(font instanceof HTMLSelectElement)) throw new Error('Missing appearance selects.');
      await act(async () => { theme.value = 'purple'; theme.dispatchEvent(new Event('change', { bubbles: true })); });
      await act(async () => { font.value = 'wenkai'; font.dispatchEvent(new Event('change', { bubbles: true })); });
      await act(async () => container.querySelector<HTMLInputElement>('#streaming-output-toggle')!.click());
      expect(props.onThemeChange).toHaveBeenCalledExactlyOnceWith('purple');
      expect(props.onManuscriptFontFamilyChange).toHaveBeenCalledExactlyOnceWith('wenkai');
      expect(props.onStreamingOutputChange).toHaveBeenCalledExactlyOnceWith(false);
      await act(async () => root.render(<SettingsDrawer {...props} manuscriptFontSize={24} />));
      expect(container.querySelector<HTMLButtonElement>('[aria-label="增大正文字号"]')?.disabled).toBe(true);
      expect(onLoadStorageLocation).toHaveBeenCalledTimes(1);
    } finally { await act(async () => root.unmount()); }
  });
});
