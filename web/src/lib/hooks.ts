import { useQuery } from '@tanstack/react-query';
import type { Address } from 'viem';
import { useReadContracts } from 'wagmi';
import { network } from '../config';
import { feedAbi, planBookClientAbi } from './abi';

export interface MenuTerm { periods: number; downBps: number; ratePpb: number; feeBps: number }
export interface MenuStock { symbol: string; address: Address; terms: MenuTerm[] }
export interface MenuBasket { id: number; name: string; stocks: { symbol: string; address: Address }[]; terms: MenuTerm[] }
/** `baskets` is empty unless this build has a BasketBook (VITE_BASKET_BOOK) and the menu lists baskets. */
export interface MenuResult { stocks: MenuStock[]; baskets: MenuBasket[]; generatedAt: string; stale: boolean }

const MENU_URL = (import.meta.env.VITE_MENU_URL as string | undefined) ?? '/api/menu';
const MENU_MAX_AGE = 48 * 3600;

/** Today's menu from the quote service (or, in local dev, straight from the published menu.json). */
export function useMenu() {
  return useQuery({
    queryKey: ['menu'],
    queryFn: async (): Promise<MenuResult> => {
      const res = await fetch(MENU_URL, { cache: 'no-store' });
      if (!res.ok) throw new Error('menu unavailable');
      const body = await res.json();
      const menu = body.menu ?? body;
      const age = Date.now() / 1000 - Date.parse(menu.generatedAt) / 1000;
      return { stocks: menu.stocks, baskets: network.basketBook ? menu.baskets ?? [] : [], generatedAt: menu.generatedAt, stale: !!body.stale || age > MENU_MAX_AGE };
    },
    refetchInterval: 60_000,
  });
}

/** Each stock's PlanBook config and its live feed price (8 decimals), quietly refreshed (D6). */
export function useStocks(stocks: Address[]) {
  const book = network.planBook!;
  const configs = useReadContracts({
    contracts: stocks.map((s) => ({ address: book, abi: planBookClientAbi, functionName: 'stockConfig' as const, args: [s] as const })),
    query: { enabled: stocks.length > 0 && !!book },
  });
  const rooms = useReadContracts({
    contracts: stocks.map((s) => ({ address: book, abi: planBookClientAbi, functionName: 'capacityLeft' as const, args: [s] as const })),
    query: { enabled: stocks.length > 0 && !!book, refetchInterval: 60_000 },
  });
  const feeds = (configs.data ?? []).map((r) => (r.status === 'success' ? (r.result as { feed: Address }).feed : undefined));
  const prices = useReadContracts({
    contracts: feeds.map((f) => ({ address: f as Address, abi: feedAbi, functionName: 'latestRoundData' as const })),
    query: { enabled: feeds.length > 0 && feeds.every(Boolean), refetchInterval: 30_000 },
  });
  return stocks.map((s, i) => {
    const c = configs.data?.[i];
    const p = prices.data?.[i];
    const cfg = c?.status === 'success' ? (c.result as { enabled: boolean; maxPrincipal: bigint; minDownBps: number; stockDecimals: number }) : undefined;
    const round = p?.status === 'success' ? (p.result as readonly [bigint, bigint, bigint, bigint, bigint]) : undefined;
    const room = rooms.data?.[i];
    return {
      stock: s, config: cfg, price: round?.[1], updatedAt: round?.[3], loading: configs.isLoading || prices.isLoading,
      /** Financed USDC still allowed under the stock's cap (PlanBook.capacityLeft); undefined while unknown. */
      room: room?.status === 'success' ? (room.result as bigint) : undefined,
    };
  });
}

export function useMarket() {
  const now = BigInt(Math.floor(Date.now() / 1000));
  return useReadContracts({
    contracts: [{ address: network.planBook!, abi: planBookClientAbi, functionName: 'marketClosed', args: [now] }],
    query: { enabled: !!network.planBook, refetchInterval: 60_000 },
  });
}
