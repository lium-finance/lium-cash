import '@fontsource-variable/inter';
import './styles/base.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { lazy, StrictMode, Suspense, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes, useLocation, useNavigationType } from 'react-router-dom';
import { WagmiProvider } from 'wagmi';
import { Layout } from './components/Layout';
import { BasketPlanPage } from './pages/BasketPlanPage';
import { Home } from './pages/Home';
import { Landing } from './pages/Landing';
import { PlanPage } from './pages/PlanPage';
import { Plans } from './pages/Plans';
import { RequestBasket } from './pages/RequestBasket';
import { SetBasket } from './pages/SetBasket';
import { SetPlan } from './pages/SetPlan';
import { HOMEPAGE, network, PRIVY_APP_ID } from './config';
import { wagmiConfig } from './wagmi';

const queryClient = new QueryClient();
// Passkey sign-in loads in its own chunk, beside the app, only when it is turned on.
const PrivyRoot = PRIVY_APP_ID ? lazy(() => import('./components/PrivyRoot')) : null;

/**
 * A page reached by a link or a button opens at its top. Without this the window keeps the place it had on the page
 * before, so a basket opened from the middle of the homepage showed its last lines first. Only a change of page
 * counts: back and forward are left to the browser, and so is a link to a part of a page.
 */
function ScrollToTop() {
  const { pathname, hash } = useLocation();
  const type = useNavigationType();
  useLayoutEffect(() => {
    if (type !== 'POP' && !hash) window.scrollTo(0, 0);
  }, [pathname]); // not `type` or `hash`: a change to either on the same page must leave the window where it is
  return null;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {PrivyRoot && (
      <Suspense fallback={null}>
        <PrivyRoot appId={PRIVY_APP_ID} />
      </Suspense>
    )}
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <ScrollToTop />
          <Routes>
            {/* The homepage has its own header and footer, so it sits outside the app's layout. */}
            {HOMEPAGE && <Route index element={<Landing />} />}
            <Route element={<Layout />}>
              {HOMEPAGE ? <Route path="stocks" element={<Home />} /> : <Route index element={<Home />} />}
              <Route path="plan/:symbol" element={<SetPlan />} />
              {/* The basket screens state BasketBook version 2's terms, so they exist only where that contract is set. */}
              {network.basketBook && <Route path="basket/:key" element={<SetBasket />} />}
              {network.basketBook && <Route path="request" element={<RequestBasket />} />}
              <Route path="plans" element={<Plans />} />
              {network.basketBook && <Route path="plans/basket/:id" element={<BasketPlanPage />} />}
              <Route path="plans/:id" element={<PlanPage />} />
              <Route path="*" element={<p className="section">That page doesn't exist.</p>} />
            </Route>
          </Routes>
        </BrowserRouter>
      </QueryClientProvider>
    </WagmiProvider>
  </StrictMode>,
);
