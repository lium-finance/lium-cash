import type { LocalAccount } from 'viem';
import type { OwnerSource } from './smartAccount';

/**
 * Bridge between Privy's React hooks (components/PrivyRoot.tsx, loaded only when VITE_PRIVY_APP_ID is set) and the
 * wagmi passkey connector, which lives outside React. PrivyRoot writes the sign-in state here; the connector reads it.
 * No Privy import here, so the Privy bundle stays out of the main chunk.
 */
interface State {
  ready: boolean;
  authenticated: boolean;
  /** The buyer's Privy embedded wallet as a viem account: the owner of their LIUM cash smart account. */
  owner: LocalAccount | null;
  login?: () => void;
  logout?: () => Promise<void>;
  /** Set when the buyer closes the sign-in or it fails. */
  error?: string;
}

let state: State = { ready: false, authenticated: false, owner: null };
const subscribers = new Set<() => boolean>();

export const passkeyBridge = {
  set(patch: Partial<State>) {
    state = { ...state, ...patch };
    for (const s of [...subscribers]) s();
  },
};

/** Resolves when pick() returns a value; rejects on timeout, or on a sign-in error when watchErrors is set. */
function until<T>(pick: () => T | null | undefined | false, ms: number, watchErrors = false): Promise<T> {
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      subscribers.delete(check);
    };
    const check = () => {
      if (watchErrors && state.error) {
        done();
        reject(Object.assign(new Error('Sign-in was closed.'), { code: 4001 }));
        return true;
      }
      const v = pick();
      if (!v) return false;
      done();
      resolve(v as T);
      return true;
    };
    const timer = setTimeout(() => {
      done();
      reject(new Error('Sign-in timed out.'));
    }, ms);
    if (!check()) subscribers.add(check);
  });
}

export const privyOwner: OwnerSource = {
  async connect() {
    await until(() => state.ready, 20_000);
    if (state.owner) return state.owner;
    state = { ...state, error: undefined };
    if (!state.authenticated) state.login?.();
    return until(() => state.owner, 300_000, true);
  },
  async restore() {
    try {
      await until(() => state.ready, 10_000);
      if (!state.authenticated) return null;
      return await until(() => state.owner, 10_000);
    } catch {
      return null;
    }
  },
  async disconnect() {
    await state.logout?.();
  },
};
