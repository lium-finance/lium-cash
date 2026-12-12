import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { parseAbi } from 'viem';
import { useAccount, useConfig, useConnect, useDisconnect, useWriteContract } from 'wagmi';
import { DOCS_URL, LIST_PATH, network } from '../config';
import { short } from '../lib/format';
import { metamaskLink } from '../lib/links';
import { TX_SUFFIX, switchToAppChain } from '../lib/tx';
import { Sheet } from './Sheet';

const faucetAbi = parseAbi(['function faucet()']);

/**
 * Test network only. The server faucet (/api/faucet) sends 2,000 test USDC, plus a little test ETH for fees when the
 * wallet has none; the wallet signs nothing. Without it, the wallet claims TestUSDC's own faucet (10,000 a day),
 * which needs ETH for the fee.
 */
function TestUsdcButton() {
  const { address, isConnected } = useAccount();
  const { writeContractAsync } = useWriteContract();
  const config = useConfig();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  if (!network.testnet || !isConnected || !address) return null;

  async function serverFaucet(): Promise<boolean> {
    const res = await fetch('/api/faucet', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address }) });
    if (res.status === 503 || res.status === 404) return false; // not set up here: use the on-chain faucet
    const body = (await res.json()) as { usdc?: string; eth?: string; message?: string };
    if (!res.ok) throw new Error(body.message ?? 'The faucet could not send right now.');
    const usdc = Number(body.usdc ?? 0);
    const eth = Number(body.eth ?? 0);
    setNote(usdc === 0 && eth === 0
      ? 'You already have enough test USDC and ETH.'
      : `Sent: ${usdc ? `${usdc.toLocaleString('en-US')} test USDC` : ''}${usdc && eth ? ' and ' : ''}${eth ? 'a little test ETH for fees' : ''}.`);
    return true;
  }

  return (
    <>
      {' '}
      <button className="btn btn-outline btn-sm" style={{ minHeight: 32, marginLeft: 8 }} disabled={busy}
        onClick={async () => {
          setBusy(true);
          setNote('Sending…');
          try {
            if (!(await serverFaucet())) {
              await switchToAppChain(config);
              await writeContractAsync({ address: network.usdc, abi: faucetAbi, functionName: 'faucet', chainId: network.chain.id, dataSuffix: TX_SUFFIX });
              setNote('Sent: 10,000 test USDC.');
            }
            await queryClient.invalidateQueries();
          } catch (e) {
            setNote(e instanceof Error && !/reject|denied|cancel/i.test(e.message) ? e.message : 'Already claimed today, or cancelled.');
          } finally {
            setBusy(false);
          }
        }}>
        {busy ? 'Sending…' : 'Get test USDC'}
      </button>
      {note && <span className="muted"> {note}</span>}
    </>
  );
}

export function Mark() {
  return (
    <svg width="28" height="28" viewBox="4 4 28 28" aria-hidden="true">
      <circle cx="18" cy="18" r="14" fill="var(--on-ink)" />
      <path d="M18 8 L20.6 15.4 L28 18 L20.6 20.6 L18 28 L15.4 20.6 L8 18 L15.4 15.4 Z" fill="var(--ink)" />
    </svg>
  );
}

/**
 * Connect (D7). Test network: the LIUM cash account first (Privy: email or passkey sign-in, gas paid by LIUM cash),
 * then any browser wallet the page can see (EIP-6963 or window.ethereum), Coinbase wallets left out because new
 * Coinbase Smart Wallet accounts cannot send on test networks (base/account-sdk#363). Base: browser wallets only,
 * Coinbase Wallet included, because the wallet itself must hold the Coinbase verifications.
 */
export function WalletButton({ onInk = true, label = 'Connect' }: { onInk?: boolean; label?: string }) {
  const { address, isConnected } = useAccount();
  const { connectors, connect, isPending } = useConnect();
  const { disconnect } = useDisconnect();
  const [open, setOpen] = useState(false);
  const cls = onInk ? 'wallet-chip' : 'btn btn-primary';
  if (isConnected && address) {
    return (
      <button className={cls} onClick={() => disconnect()} title="Disconnect">
        {onInk && <span aria-hidden="true">■ </span>}{short(address)}
      </button>
    );
  }
  const hasWindowWallet = typeof window !== 'undefined' && 'ethereum' in window;
  const isCoinbase = (c: (typeof connectors)[number]) => network.testnet && /coinbase/i.test(`${c.id} ${c.name}`);
  const discovered = connectors.filter((c) => c.id !== 'injected' && c.id !== 'privy' && !isCoinbase(c));
  const options = [
    ...connectors.filter((c) => c.id === 'privy'),
    ...(discovered.length > 0 ? discovered : connectors.filter((c) => c.id === 'injected' && hasWindowWallet)),
  ];
  const pick = (c: (typeof connectors)[number]) => {
    setOpen(false);
    connect({ connector: c });
  };
  return (
    <>
      <button className={cls} disabled={isPending} onClick={() => (options.length === 1 ? pick(options[0]) : setOpen(true))}>
        {isPending ? 'Connecting…' : label}
      </button>
      {open && (
        <Sheet labelledBy="connect-h" onClose={() => setOpen(false)}>
          <div className="connect">
            <div className="sheet-head">
              <h2 id="connect-h" className="heading">Connect a wallet</h2>
              <p>You pay in USDC on {network.chain.name}. Connecting only shows your address. Nothing is paid until you confirm a plan.</p>
            </div>
            <div className="options">
              {options.map((c) => (
                <button key={c.uid} className="option" onClick={() => pick(c)}>
                  <span className="disc" aria-hidden="true">
                    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5">
                      {c.id === 'privy'
                        ? <><circle cx="7" cy="10" r="3.5" /><path d="M10.5 10H18M15 10V13M17.5 10V12.5" /></>
                        : <><rect x="2.5" y="5" width="15" height="11" rx="2.5" /><path d="M13 10.5H17.5" /></>}
                    </svg>
                  </span>
                  <span className="option-text">
                    <span className="option-title">
                      {c.id === 'privy' ? 'Email or passkey' : c.id === 'injected' ? 'Browser wallet' : c.name}
                      {c.id === 'privy' && <span className="pill">Easiest</span>}
                    </span>
                    <span className="option-sub">
                      {c.id === 'privy'
                        ? 'No wallet app needed. One confirmation per plan, no network fee.'
                        : 'Use the wallet in this browser. You pay the network fee in ETH, about $0.01.'}
                    </span>
                  </span>
                  <svg className="chev" width="8" height="14" viewBox="0 0 8 14" aria-hidden="true"><path d="M1 1L7 7L1 13" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>
                </button>
              ))}
            </div>
            {options.length === 0 && (
              <>
                <p className="row-sub">No wallet found in this browser. Open LIUM cash inside your wallet app, or in a browser with a wallet extension.</p>
                <a className="btn btn-primary" href={metamaskLink(window.location.host, window.location.pathname)}>Open in MetaMask</a>
                <button className="btn btn-outline" onClick={() => setOpen(false)}>Close</button>
              </>
            )}
            <p className="net-line"><i aria-hidden="true" />{network.chain.name}{network.testnet ? '' : ' mainnet'}</p>
          </div>
        </Sheet>
      )}
    </>
  );
}

const LINKS = [
  { to: LIST_PATH, label: network.basketBook ? 'Baskets' : 'Stocks', end: true },
  { to: '/plans', label: 'Your plans', end: false },
];

export function Layout() {
  return (
    <div className="shell">
      <header className="header">
        <div className="header-inner">
          <NavLink to="/" className="brand" aria-label="LIUM cash home">
            <Mark />
            <span><span className="brand-lium">LIUM</span> cash</span>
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
