import { ReactNode, useMemo } from "react";
import { WalletAdapterNetwork } from "@solana/wallet-adapter-base";
import type { NetworkId } from "@orderly.network/types";
import { WalletConnectorProvider } from "@orderly.network/wallet-connector";
import { getRuntimeConfigBoolean } from "@/utils/runtime-config";
import {
  getEvmInitialConfig,
  getSolanaWallets,
} from "../../utils/walletConfig";

interface WalletConnectorProps {
  children: ReactNode;
  networkId: NetworkId;
}

const WalletConnector = ({ children, networkId }: WalletConnectorProps) => {
  const disableEVMWallets = getRuntimeConfigBoolean("VITE_DISABLE_EVM_WALLETS");
  const disableSolanaWallets = getRuntimeConfigBoolean(
    "VITE_DISABLE_SOLANA_WALLETS",
  );

  const evmInitial = useMemo(
    () => (disableEVMWallets ? undefined : getEvmInitialConfig()),
    [disableEVMWallets],
  );

  const solanaInitial = useMemo(
    () =>
      disableSolanaWallets
        ? undefined
        : {
            network:
              networkId === "mainnet"
                ? WalletAdapterNetwork.Mainnet
                : WalletAdapterNetwork.Devnet,
            wallets: getSolanaWallets(networkId),
          },
    [disableSolanaWallets, networkId],
  );

  return (
    <WalletConnectorProvider
      solanaInitial={solanaInitial}
      evmInitial={evmInitial}
    >
      {children}
    </WalletConnectorProvider>
  );
};

export default WalletConnector;
