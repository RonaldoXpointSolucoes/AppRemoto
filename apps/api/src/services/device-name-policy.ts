function stripAccents(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

const GENERIC_MACHINE_OR_ROLE_REGEX =
  /^((SERVIDOR|SERVER|CAIXA|PDV|BALANCA|GARCOM|ESCRITORIO|COZINHA|ESTOQUE|RETAGUARDA|TOTEM|TERMINAL|ESTACAO|RECEPCAO|FINANCEIRO|DELIVERY|KDS|MAQUINA|COMPUTADOR|PC|NOTEBOOK|WORKSTATION)(\s*[-_#]?\s*\d+)?|DESKTOP-[A-Z0-9-]+|WIN-[A-Z0-9-]+|LAPTOP-[A-Z0-9-]+)$/i;

/**
 * Identifies unbranded machine/role labels or hostnames so generic names
 * never lock `[nome_editado:1]` or overwrite a descriptive company device name.
 */
export function isGenericOrAutoDisplayName(name?: string | null, rustdeskId?: string | null): boolean {
  const trimmed = (name ?? '').trim();
  if (!trimmed) return true;

  const rdDigits = (rustdeskId ?? '').replace(/\D+/g, '');
  const nameDigits = trimmed.replace(/\D+/g, '');
  if (rdDigits.length >= 6 && nameDigits === rdDigits) {
    return true;
  }

  const normalized = stripAccents(trimmed);
  if (GENERIC_MACHINE_OR_ROLE_REGEX.test(normalized)) {
    return true;
  }

  if (
    /^((DESKTOP|WIN|LAPTOP|WORKSTATION|PC|COMPUTADOR|MAQUINA)[-_\s]|[A-Z0-9À-Ú]+\s*-\s*PC$)/i.test(
      trimmed,
    )
  ) {
    return true;
  }

  return false;
}
