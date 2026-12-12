/** Display names and logos. Logo paths are the Simple Icons glyphs placed in the Paper design. */
const LOGOS: Record<string, string> = {
  NVDA: 'M8.948 8.798v-1.43a6.7 6.7 0 0 1 .424-.018c3.922-.124 6.493 3.374 6.493 3.374s-2.774 3.851-5.75 3.851c-.398 0-.787-.062-1.158-.185v-4.346c1.528.185 1.837.857 2.747 2.385l2.04-1.714s-1.492-1.952-4-1.952a6.016 6.016 0 0 0-.796.035m0-4.735v2.138l.424-.027c5.45-.185 9.01 4.47 9.01 4.47s-4.08 4.964-8.33 4.964c-.37 0-.733-.035-1.095-.097v1.325c.3.035.61.062.91.062 3.957 0 6.82-2.023 9.593-4.408.459.371 2.34 1.263 2.73 1.652-2.633 2.208-8.772 3.984-12.253 3.984-.335 0-.653-.018-.971-.053v1.864H24V4.063zm0 10.326v1.131c-3.657-.654-4.673-4.46-4.673-4.46s1.758-1.944 4.673-2.262v1.237H8.94c-1.528-.186-2.73 1.245-2.73 1.245s.68 2.412 2.739 3.11M2.456 10.9s2.164-3.197 6.5-3.533V6.201C4.153 6.59 0 10.653 0 10.653s2.35 6.802 8.948 7.42v-1.237c-4.84-.6-6.492-5.936-6.492-5.936z',
  AAPL: 'M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701',
  TSLA: 'M12 5.362l2.475-3.026s4.245.09 8.471 2.054c-1.082 1.636-3.231 2.438-3.231 2.438-.146-1.439-1.154-1.79-4.354-1.79L12 24 8.619 5.034c-3.18 0-4.188.354-4.335 1.792 0 0-2.146-.795-3.229-2.43C5.28 2.431 9.525 2.34 9.525 2.34L12 5.362l-.004.002H12v-.002zm0-3.899c3.415-.03 7.326.528 11.328 2.28.535-.968.672-1.395.672-1.395C19.625.612 15.528.015 12 0 8.472.015 4.375.61 0 2.349c0 0 .195.525.672 1.396C4.674 1.989 8.585 1.435 12 1.46v.003z',
  GOOGL: 'M12.48 10.92v3.28h7.84c-.24 1.84-.853 3.187-1.787 4.133-1.147 1.147-2.933 2.4-6.053 2.4-4.827 0-8.6-3.893-8.6-8.72s3.773-8.72 8.6-8.72c2.6 0 4.507 1.027 5.907 2.347l2.307-2.307C18.747 1.44 16.133 0 12.48 0 5.867 0 .307 5.387.307 12s5.56 12 12.173 12c3.573 0 6.267-1.173 8.373-3.36 2.16-2.16 2.84-5.213 2.84-7.667 0-.76-.053-1.467-.173-2.053H12.48z',
  META: 'M6.915 4.03c-1.968 0-3.683 1.28-4.871 3.113C.704 9.208 0 11.883 0 14.449c0 .706.07 1.369.21 1.973a6.624 6.624 0 0 0 .265.86 5.297 5.297 0 0 0 .371.761c.696 1.159 1.818 1.927 3.593 1.927 1.497 0 2.633-.671 3.965-2.444.76-1.012 1.144-1.626 2.663-4.32l.756-1.339.186-.325c.061.1.121.196.183.3l2.152 3.595c.724 1.21 1.665 2.556 2.47 3.314 1.046.987 1.992 1.22 3.06 1.22 1.075 0 1.876-.355 2.455-.843a3.743 3.743 0 0 0 .81-.973c.542-.939.861-2.127.861-3.745 0-2.72-.681-5.357-2.084-7.45-1.282-1.912-2.957-2.93-4.716-2.93-1.047 0-2.088.467-3.053 1.308-.652.57-1.257 1.29-1.82 2.05-.69-.875-1.335-1.547-1.958-2.056-1.182-.966-2.315-1.303-3.454-1.303zm10.16 2.053c1.147 0 2.188.758 2.992 1.999 1.132 1.748 1.647 4.195 1.647 6.4 0 1.548-.368 2.9-1.839 2.9-.58 0-1.027-.23-1.664-1.004-.496-.601-1.343-1.878-2.832-4.358l-.617-1.028a44.908 44.908 0 0 0-1.255-1.98c.07-.109.141-.224.211-.327 1.12-1.667 2.118-2.602 3.358-2.602zm-10.201.553c1.265 0 2.058.791 2.675 1.446.307.327.737.871 1.234 1.579l-1.02 1.566c-.757 1.163-1.882 3.017-2.837 4.338-1.191 1.649-1.81 1.817-2.486 1.817-.524 0-1.038-.237-1.383-.794-.263-.426-.464-1.13-.464-2.046 0-2.221.63-4.535 1.66-6.088.454-.687.964-1.226 1.533-1.533a2.264 2.264 0 0 1 1.088-.285z',
  MSFT: 'M2 2h9.5v9.5H2zM12.5 2H22v9.5h-9.5zM2 12.5h9.5V22H2zM12.5 12.5H22V22h-9.5z',
};

/** Amazon as the Paper design draws it: the smile and its arrow are strokes, so it cannot be one filled path. */
const AMZN = (
  <>
    <path d="M2.5 14.5c5.6 4.2 13 4.2 18.6 0.4" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
    <path d="M17.6 13.2l4.2.6-1.2 4" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M8.2 10.6c0-2 1.6-3 3.8-3s3.8 1 3.8 3-1.6 3-3.8 3-3.8-1-3.8-3z" fill="currentColor" />
  </>
);

/** The glyph's size in each disc the Paper design draws; any other disc gets DESIGN.md's 45%. */
const GLYPH: Record<number, number> = { 20: 11, 32: 16, 40: 20, 44: 20, 56: 26, 64: 29 };

const NAMES: Record<string, string> = {
  NVDA: 'NVIDIA', AAPL: 'Apple', TSLA: 'Tesla', GOOGL: 'Alphabet', META: 'Meta', MSFT: 'Microsoft',
  AMZN: 'Amazon', INTC: 'Intel', CRCL: 'Circle', MSTR: 'Strategy',
  'BRK.B': 'Berkshire Hathaway', KO: 'Coca-Cola', MCD: "McDonald's",
};

/** Token symbol -> ticker: NVDAc -> NVDA, tNVDAc (test) -> NVDA. */
export function tickerOf(symbol: string): string {
  return symbol.replace(/^t(?=[A-Z])/, '').replace(/c$/, '');
}

export function stockName(symbol: string): string {
  return NAMES[tickerOf(symbol)] ?? tickerOf(symbol);
}

/** Whether a stock has a drawn logo. One without is a disc with its first two letters. */
export function hasLogo(symbol: string): boolean {
  const t = tickerOf(symbol);
  return t === 'AMZN' || t in LOGOS;
}

/** A basket's logos on one line, as the Paper design draws them: the stocks that have a logo, then "+N" for the rest. */
export function LogoStrip({ symbols }: { symbols: string[] }) {
  const drawn = symbols.filter(hasLogo);
  const more = symbols.length - drawn.length;
  return (
    <span className="logo-strip" aria-hidden="true">
      {drawn.map((s) => <StockLogo key={s} symbol={s} size={20} />)}
      {more > 0 && <span className="logo-more">+{more}</span>}
    </span>
  );
}

export function StockLogo({ symbol, size = 44 }: { symbol: string; size?: number }) {
  const t = tickerOf(symbol);
  const glyph = GLYPH[size] ?? Math.round(size * 0.45);
  return (
    <span className="disc" style={{ width: size, height: size }} aria-hidden="true">
      {hasLogo(symbol) ? (
        <svg width={glyph} height={glyph} viewBox="0 0 24 24">
          {t === 'AMZN' ? AMZN : <path d={LOGOS[t]} fill="currentColor" />}
        </svg>
      ) : (
        t.slice(0, 2)
      )}
    </span>
  );
}
