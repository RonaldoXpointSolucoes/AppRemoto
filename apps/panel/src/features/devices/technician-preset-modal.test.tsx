// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { isMacBridgeExclusiveSchemeEnabled } from './rustdesk-launch';
import { TechnicianPresetModal } from './technician-preset-modal';

const originalUserAgent = navigator.userAgent;

afterEach(() => {
  Object.defineProperty(window.navigator, 'userAgent', {
    value: originalUserAgent,
    configurable: true,
  });
  window.localStorage.clear();
  vi.restoreAllMocks();
});

it('auto-selects macOS tab on Mac clients, copies automated zsh bridge installer, and toggles exclusive xpoint-rustdesk:// scheme', async () => {
  Object.defineProperty(window.navigator, 'userAgent', {
    value:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7_1) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
    configurable: true,
  });
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(window.navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  });

  render(
    <TechnicianPresetModal
      isOpen
      onClose={vi.fn()}
      peers={[
        { rustdeskId: '124728515', alias: 'BURGUER PLUS - SERVIDOR' },
        { rustdeskId: '247357244', alias: 'X-POINT - SERVER' },
      ]}
    />
  );

  expect(screen.getByRole('heading', { name: /Padrão Técnico Automático \(macOS\)/ })).toBeInTheDocument();
  expect(screen.getByText('2 máquina(s)')).toBeInTheDocument();

  await userEvent.click(screen.getByRole('button', { name: /Copiar Comando Automático \(Terminal do Mac\)/ }));
  expect(writeText).toHaveBeenCalledTimes(1);
  const copiedScript = writeText.mock.calls[0]?.[0] as string;
  expect(copiedScript).toContain('XPointRustDeskBridge.app');
  expect(copiedScript).toContain('BURGUER PLUS - SERVIDOR');
  expect(copiedScript).toContain('X-POINT - SERVER');
  expect(copiedScript).toContain("enable-hwcodec");

  const checkbox = screen.getByRole('checkbox');
  expect(checkbox).not.toBeChecked();
  expect(isMacBridgeExclusiveSchemeEnabled()).toBe(false);

  await userEvent.click(checkbox);
  expect(checkbox).toBeChecked();
  expect(isMacBridgeExclusiveSchemeEnabled()).toBe(true);

  await userEvent.click(screen.getByRole('tab', { name: /Windows \(PowerShell\)/ }));
  expect(screen.getByRole('heading', { name: /Padrão Técnico Automático \(Windows\)/ })).toBeInTheDocument();
});
