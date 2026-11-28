type UnknownRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is UnknownRecord =>
  typeof value === "object" && value !== null;

const getSessionMethods = (source: unknown): string[] | null => {
  if (!isRecord(source)) return null;

  // web3-onboard's WalletConnect module exposes the session object itself as
  // `wallet.instance` (namespaces at the top level), and the live provider as
  // `wallet.provider.connector` (session under `.session`).
  const candidates: unknown[] = [source, source.provider, source.connector];
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    const session = isRecord(candidate.session) ? candidate.session : candidate;
    const namespaces = session.namespaces;
    if (!isRecord(namespaces)) continue;

    const evmNamespaces = Object.entries(namespaces).filter(
      ([key]) => key === "eip155" || key.startsWith("eip155:"),
    );
    if (!evmNamespaces.length) continue;

    return evmNamespaces.flatMap(([, namespace]) => {
      if (!isRecord(namespace) || !Array.isArray(namespace.methods)) return [];
      return namespace.methods.filter(
        (method): method is string => typeof method === "string",
      );
    });
  }

  return null;
};

/**
 * WalletConnect sessions persist their approved RPC methods. Older sessions
 * may predate the required EIP-712 method used by Orderly account registration
 * and trading-key authorization. Return null for non-WalletConnect providers.
 */
export function getEvmWalletSessionMethods(wallet: unknown): string[] | null {
  if (!isRecord(wallet)) return null;
  return (
    getSessionMethods(wallet.instance) ??
    getSessionMethods(wallet.provider)
  );
}

export function walletSessionNeedsOrderlyTypedData(wallet: unknown): boolean {
  const methods = getEvmWalletSessionMethods(wallet);
  return methods !== null && !methods.includes("eth_signTypedData_v4");
}
