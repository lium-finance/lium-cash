import '@fontsource-variable/inter';
import './styles/base.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { WagmiProvider } from 'wagmi';
import { Layout } from './components/Layout';
import { Home } from './pages/Home';
import { PlanPage } from './pages/PlanPage';
import { Plans } from './pages/Plans';
import { SetPlan } from './pages/SetPlan';
import { wagmiConfig } from './wagmi';

const queryClient = new QueryClient();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <Routes>
            <Route element={<Layout />}>
              <Route index element={<Home />} />
              <Route path="plan/:symbol" element={<SetPlan />} />
              <Route path="plans" element={<Plans />} />
              <Route path="plans/:id" element={<PlanPage />} />
              <Route path="*" element={<p className="section">That page doesn't exist.</p>} />
            </Route>
          </Routes>
        </BrowserRouter>
      </QueryClientProvider>
    </WagmiProvider>
  </StrictMode>,
);
