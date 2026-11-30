export class OperatorSetupDenied extends Error {}
export class DeviceToolError extends Error {
  readonly code: 'ACCESS_DENIED' | 'DEVICE_OFFLINE' | 'RUSTDESK_PEER_OFFLINE' | 'HEARTBEAT_UNCONFIRMED' |
    'INVALID_RUSTDESK_ID' | 'CREDENTIAL_UNAVAILABLE' | 'CONNECT_UNAVAILABLE' | 'DEVICE_BUSY';
  readonly statusCode: 403 | 409 | 503;
  readonly publicMessage?: string;
  constructor(
    code: DeviceToolError['code'],
    statusCode: DeviceToolError['statusCode'] = 503,
    publicMessage?: string,
  ) {
    super(code);
    this.code = code;
    this.statusCode = statusCode;
    if (publicMessage) this.publicMessage = publicMessage;
  }
}
