import binanceWallet from "@binance/w3w-blocknative-connector";
import {
  createDefaultAddressSelector,
  createDefaultAuthorizationResultCache,
  SolanaMobileWalletAdapter,
} from "@solana-mobile/wallet-adapter-mobile";
import {
  Adapter,
  WalletError,
  WalletAdapterNetwork,
  WalletNotReadyError,
} from "@solana/wallet-adapter-base";
import {
  LedgerWalletAdapter,
  PhantomWalletAdapter,
  SolflareWalletAdapter,
} from "@solana/wallet-adapter-wallets";
import injectedOnboard, { ProviderLabel } from "@web3-onboard/injected-wallets";
import walletConnectOnboard from "@web3-onboard/walletconnect";
import { CreateConnectorFn } from "wagmi";
import { injected, walletConnect } from "wagmi/connectors";
import type { NetworkId } from "@orderly.network/types";
import { getRuntimeConfig, getRuntimeConfigBoolean } from "./runtime-config";

export const getEvmConnectors = (): CreateConnectorFn[] => {
  const walletConnectProjectId = getRuntimeConfig(
    "VITE_WALLETCONNECT_PROJECT_ID",
  );
  const isBrowser = typeof window !== "undefined";

  const connectors: CreateConnectorFn[] = [injected()];

  if (walletConnectProjectId && isBrowser) {
    connectors.push(
      walletConnect({
        projectId: walletConnectProjectId,
        showQrModal: true,
        metadata: {
          name: getRuntimeConfig("VITE_APP_NAME") || "Orderly App",
          description:
            getRuntimeConfig("VITE_APP_DESCRIPTION") || "Orderly Application",
          url: window.location.origin,
          icons: [`${window.location.origin}/favicon.webp`],
        },
      }),
    );
  }

  return connectors;
};

export const getSolanaWallets = (networkId: NetworkId) => {
  const isBrowser = typeof window !== "undefined";

  if (!isBrowser) {
    return [];
  }

  return [
    new PhantomWalletAdapter(),
    new SolflareWalletAdapter(),
    new LedgerWalletAdapter(),
    new SolanaMobileWalletAdapter({
      addressSelector: createDefaultAddressSelector(),
      appIdentity: {
        uri: `${location.protocol}//${location.host}`,
      },
      authorizationResultCache: createDefaultAuthorizationResultCache(),
      chain:
        networkId === "mainnet"
          ? WalletAdapterNetwork.Mainnet
          : WalletAdapterNetwork.Devnet,
      onWalletNotFound: (adapter: SolanaMobileWalletAdapter) => {
        console.log("-- mobile wallet adapter", adapter);
        return Promise.reject(new WalletNotReadyError("wallet not ready"));
      },
    }),
  ];
};

export const getSolanaConfig = (networkId: NetworkId) => {
  return {
    wallets: getSolanaWallets(networkId),
    onError: (error: WalletError, adapter?: Adapter) => {
      console.log("-- error", error, adapter);
    },
  };
};

const getWalletConnectChainOptions = () => {
  const parseIds = (value: string) =>
    value
      .split(",")
      .map((part) => Number(part.trim()))
      .filter(
        (id) =>
          Number.isSafeInteger(id) &&
          id > 0 &&
          id !== 900900900 &&
          id !== 901901901,
      );

  const supportedChains = [
    ...(!getRuntimeConfigBoolean("VITE_DISABLE_MAINNET")
      ? parseIds(getRuntimeConfig("VITE_ORDERLY_MAINNET_CHAINS") ?? "")
      : []),
    ...(!getRuntimeConfigBoolean("VITE_DISABLE_TESTNET")
      ? parseIds(getRuntimeConfig("VITE_ORDERLY_TESTNET_CHAINS") ?? "")
      : []),
  ].filter((id, index, all) => all.indexOf(id) === index);

  const configuredDefault = Number(getRuntimeConfig("VITE_DEFAULT_CHAIN"));
  const requiredChain = supportedChains.includes(configuredDefault)
    ? configuredDefault
    : supportedChains[0];

  if (!requiredChain) return {};

  return {
    requiredChains: [requiredChain],
    optionalChains: supportedChains.filter((id) => id !== requiredChain),
  };
};

export const getOnboardEvmWallets = () => {
  const walletConnectProjectId = getRuntimeConfig(
    "VITE_WALLETCONNECT_PROJECT_ID",
  );
  const isBrowser = typeof window !== "undefined";

  if (!isBrowser) {
    return [];
  }

  return [
    injectedOnboard({
      displayUnavailable: [ProviderLabel.Brave],
    }),
    binanceWallet({ options: { lng: "en" } }),
    ...(walletConnectProjectId
      ? [
          walletConnectOnboard({
            projectId: walletConnectProjectId,
            // The initial Orderly sign-in uses personal_sign; account creation and
            // trading authorization then require EIP-712 v4. Both must be approved
            // when the WalletConnect session is first established.
            additionalRequiredMethods: [
              "personal_sign",
              "eth_signTypedData_v4",
            ],
            ...getWalletConnectChainOptions(),
            qrModalOptions: {
              themeMode: "dark",
            },
            dappUrl: window.location.origin,
          }),
        ]
      : []),
  ];
};

export const getEvmInitialConfig = () => {
  const wallets = getOnboardEvmWallets();
  const brokerName = getRuntimeConfig("VITE_ORDERLY_BROKER_NAME") || "FrostDex";

  return wallets.length > 0
    ? {
        options: {
          wallets,
          appMetadata: {
            name: brokerName,
            description: brokerName,
          },
        },
      }
    : undefined;
};
