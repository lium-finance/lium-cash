import { useState } from 'react';
import type { Address } from 'viem';
import { network } from '../config';
import { COINBASE_VERIFY_URL, postAccess, type Access } from '../lib/access';
import { Sheet } from './Sheet';

function Step({ done, title, children }: { done: boolean; title: string; children?: React.ReactNode }) {
  return (
    <li className="check-step">
      <span className="check-mark" data-done={done} aria-hidden="true">{done ? '✓' : ''}</span>
      <div style={{ flex: 1 }}>
        <p className="row-name" style={{ margin: 0 }}>{title}<span className="sr-only">{done ? ', done' : ', to do'}</span></p>
        {children}
      </div>
    </li>
  );
}

/**
 * The access checklist (D4, DT2): Coinbase check, acknowledgement, and an invite code only while the service asks
 * for one (off since 13 Dec 2026). Opens from Pay on the first plan; never shown on Your plans. `onReady` continues
 * to Pay once every step shown is done. On Base the Coinbase step is left out while the service has that check
 * switched off. `rule` replaces the sentences about how a plan works
 * (basket plans end by the keep rule, not by a split at that day's price); the country sentence stays.
 */
export function AccessSheet({ wallet, access, ack, onAck, onUpdate, onReady, onClose, rule }: {
  wallet: Address;
  access: Access | undefined;
  ack: boolean;
  onAck: () => void;
  onUpdate: (a: Access) => void;
  onReady: () => void;
  onClose: () => void;
  rule?: string;
}) {
  const [code, setCode] = useState('');
  const [checking, setChecking] = useState(false);
  const [failed, setFailed] = useState(false);
  const [ticked, setTicked] = useState(ack);

  async function recheck(invite?: string) {
    setChecking(true);
    setFailed(false);
    try {
      onUpdate(await postAccess(wallet, invite));
    } catch {
      setFailed(true);
    } finally {
      setChecking(false);
    }
  }

  const a = access;
  const inviteDone = a?.invite === 'ok' || a?.invite === 'off';
  const coinbaseDone = a?.coinbase === 'ok' || a?.coinbase === 'off';
  const ready = !!a?.ready && ack;

  return (
    <Sheet labelledBy="access-h" onClose={onClose}>
      <h2 id="access-h" className="heading">Before your first plan</h2>
      {(failed || !a) && !checking && (
        <p className="notice notice-error" role="alert">
          We couldn't check access right now. <button className="link-btn" onClick={() => recheck()}>Try again</button>
        </p>
      )}
      {a?.country === 'blocked' && <p className="notice notice-error" role="alert">LIUM cash doesn't offer new plans where you are.</p>}
      {a?.country === 'unknown' && <p className="notice" role="alert">We couldn't tell where you're connecting from, so new plans can't start. Try again on another network.</p>}
      <ol className="check-list" aria-busy={checking}>
        {a && a.invite !== 'off' && <Step done={inviteDone} title="Invite code">
          {a?.invite === 'ok' && <p className="row-sub" style={{ margin: 0 }}>Accepted for this wallet.</p>}
          {a?.invite === 'pending' && !coinbaseDone && <p className="row-sub" style={{ margin: 0 }}>Checked once your Coinbase check passes.</p>}
          {a?.invite === 'unavailable' && <p className="row-sub" style={{ margin: 0 }}>We couldn't check invites right now. Try again in a few minutes.</p>}
          {(a?.invite === 'required' || a?.invite === 'unknown' || a?.invite === 'taken') && (
            <form className="invite-form" onSubmit={(e) => { e.preventDefault(); recheck(code); }}>
              <label htmlFor="invite" className="sr-only">Invite code</label>
              <input id="invite" className="input" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" autoCapitalize="characters"
                aria-invalid={a.invite !== 'required'} aria-describedby="invite-help" placeholder="LIUM-XXXX" data-autofocus />
              <button className="btn btn-outline btn-sm" disabled={checking || code.trim().length < 4}>Use code</button>
              <p id="invite-help" className={a.invite === 'required' ? 'field-help' : 'field-error'} style={{ flexBasis: '100%' }}>
                {a.invite === 'required' ? 'LIUM cash is invite-only for now.' : a.invite === 'unknown' ? 'That invite code is not valid.' : 'That code is already used by another wallet.'}
              </p>
            </form>
          )}
        </Step>}
        {(a?.coinbase !== 'off' || network.testnet) && (
          <Step done={coinbaseDone} title={a?.coinbase === 'off' ? 'Coinbase check: not needed on the test network' : 'Coinbase Verified Account and Country'}>
            {a?.coinbase === 'ok' && <p className="row-sub" style={{ margin: 0 }}>Verified.</p>}
            {(a?.coinbase === 'not_verified' || a?.coinbase === 'no_country') && (
              <p className="row-sub" style={{ margin: 0 }}>
                <a href={COINBASE_VERIFY_URL} target="_blank" rel="noreferrer">Verify this address at Coinbase</a>
                {a.coinbase === 'no_country' ? ', including your country' : ''}, then{' '}
                <button className="link-btn" disabled={checking} onClick={() => recheck()}>check again</button>.
              </p>
            )}
            {a?.coinbase === 'country_blocked' && <p className="row-sub danger-text" style={{ margin: 0 }}>Your country isn't supported.</p>}
            {a?.coinbase === 'unavailable' && (
              <p className="row-sub" style={{ margin: 0 }}>We couldn't check right now. <button className="link-btn" disabled={checking} onClick={() => recheck()}>Check again</button></p>
            )}
          </Step>
        )}
        <Step done={ack} title="How it works">
          <label className="ack">
            <input type="checkbox" checked={ticked || ack} disabled={ack} onChange={(e) => setTicked(e.target.checked)} />
            <span>
              {rule ?? "I pay part today and the rest in payments. If I stop paying, LIUM takes stock worth what I still owe at that day's price, and the rest is mine."}{' '}
              I'm not in the United States or the United Kingdom.
            </span>
          </label>
          {!ack && <button className="btn btn-outline btn-sm" style={{ marginTop: 'var(--space-2)' }} disabled={!ticked} onClick={onAck}>I understand</button>}
        </Step>
      </ol>
      {checking && <p className="row-sub" role="status">Checking…</p>}
      <button className="btn btn-primary" disabled={!ready} onClick={onReady}>Continue to pay</button>
      <button className="btn btn-outline" onClick={onClose}>Not now</button>
    </Sheet>
  );
}
