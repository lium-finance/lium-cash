import { useState } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { parseAbi } from 'viem';
import { useAccount, useConnect, useDisconnect, useWriteContract } from 'wagmi';
import { DOCS_URL, network } from '../config';
import { short } from '../lib/format';
import { DATA_SUFFIX } from '../lib/tx';

const faucetAbi = parseAbi(['function faucet()']);

/** Test network only: TestUSDC gives 10,000 test USDC once a day. */
function TestUsdcButton() {
  const { isConnected } = useAccount();
  const { writeContractAsync, isPending } = useWriteContract();
  const [note, setNote] = useState('');
  if (!network.testnet || !isConnected) return null;
  return (
    <>
      {' '}
      <button className="btn btn-outline btn-sm" style={{ minHeight: 32, marginLeft: 8 }} disabled={isPending}
        onClick={async () => {
          try {
            await writeContractAsync({ address: network.usdc, abi: faucetAbi, functionName: 'faucet', dataSuffix: DATA_SUFFIX });
            setNote('Sent: 10,000 test USDC.');
          } catch {
            setNote('Already claimed today, or cancelled.');
          }
        }}>
        Get test USDC
      </button>
      {note && <span className="muted"> {note}</span>}
    </>
  );
}

function Mark() {
  return (
    <svg width="28" height="28" viewBox="0 0 36 36" aria-hidden="true">
      <circle cx="18" cy="18" r="18" fill="var(--on-ink)" />
      <path d="M18 8 L20.6 15.4 L28 18 L20.6 20.6 L18 28 L15.4 20.6 L8 18 L15.4 15.4 Z" fill="var(--ink)" />
    </svg>
  );
}

export function WalletButton() {
  const { address, isConnected } = useAccount();
  const { connectors, connect, isPending } = useConnect();
  const { disconnect } = useDisconnect();
  if (isConnected && address) {
    return (
      <button className="wallet-chip" onClick={() => disconnect()} title="Disconnect">
        {short(address)}
      </button>
    );
  }
  const smart = connectors.find((c) => c.id === 'coinbaseWalletSDK') ?? connectors[0];
  return (
    <button className="wallet-chip" disabled={isPending} onClick={() => connect({ connector: smart })}>
      {isPending ? 'Connecting…' : 'Connect'}
    </button>
  );
}

const LINKS = [
  { to: '/', label: 'Stocks', end: true },
  { to: '/plans', label: 'Your plans', end: false },
];

export function Layout() {
  return (
    <div className="shell">
      <header className="header">
        <div className="header-inner">
          <NavLink to="/" className="brand" aria-label="lium.cash home">
            <Mark />
            lium.cash
          </NavLink>
          <nav className="header-links" aria-label="Main">
            {LINKS.map((l) => (
              <NavLink key={l.to} to={l.to} end={l.end}>
                {l.label}
              </NavLink>
            ))}
            <a href={DOCS_URL}>How it works</a>
          </nav>
          <WalletButton />
        </div>
      </header>
      {network.testnet && (
        <p className="notice" style={{ borderRadius: 0, textAlign: 'center', margin: 0 }}>
          Test network ({network.label}): test USDC, and payments every hour instead of every month.
          <TestUsdcButton />
        </p>
      )}
      <main className="main">
        <Outlet />
      </main>
      <div className="tabbar">
        <nav aria-label="Main">
          {LINKS.map((l) => (
            <NavLink key={l.to} to={l.to} end={l.end}>
              {l.label}
            </NavLink>
          ))}
          <a href={DOCS_URL}>How it works</a>
        </nav>
      </div>
    </div>
  );
}
