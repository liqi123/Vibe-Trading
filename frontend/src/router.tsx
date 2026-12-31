import { Suspense, lazy, type ComponentType } from "react";
import { createBrowserRouter } from "react-router-dom";
import { Layout } from "@/components/layout/Layout";

const Home = lazy(() => import("@/pages/Home").then((m) => ({ default: m.Home })));
const Agent = lazy(() => import("@/pages/Agent").then((m) => ({ default: m.Agent })));
const RunDetail = lazy(() =>
  import("@/pages/RunDetail").then((m) => ({ default: m.RunDetail })),
);
const Compare = lazy(() =>
  import("@/pages/Compare").then((m) => ({ default: m.Compare })),
);
const Settings = lazy(() =>
  import("@/pages/Settings").then((m) => ({ default: m.Settings })),
);
const Runtime = lazy(() =>
  import("@/pages/Runtime").then((m) => ({ default: m.Runtime })),
);
const Reports = lazy(() =>
  import("@/pages/Reports").then((m) => ({ default: m.Reports })),
);
const Correlation = lazy(() =>
  import("@/pages/Correlation").then((m) => ({ default: m.Correlation })),
);
const AlphaZoo = lazy(() =>
  import("@/pages/AlphaZoo").then((m) => ({ default: m.AlphaZoo })),
);
const PaperTrading = lazy(() =>
  import("@/pages/PaperTrading").then((m) => ({ default: m.PaperTrading })),
);
const DailyScan = lazy(() =>
  import("@/pages/DailyScan").then((m) => ({ default: m.DailyScan })),
);
const Tools = lazy(() =>
  import("@/pages/Tools").then((m) => ({ default: m.Tools })),
);
const Workbench = lazy(() =>
  import("@/pages/Workbench").then((m) => ({ default: m.Workbench })),
);
const Watchlist = lazy(() =>
  import("@/pages/Watchlist").then((m) => ({ default: m.Watchlist })),
);
const Overview = lazy(() =>
  import("@/pages/Overview").then((m) => ({ default: m.Overview })),
);
const CalcTools = lazy(() =>
  import("@/pages/CalcTools").then((m) => ({ default: m.CalcTools })),
);
const TradeJournal = lazy(() =>
  import("@/pages/tools/TradeJournal").then((m) => ({ default: m.TradeJournal })),
);
const AIAnalysis = lazy(() =>
  import("@/pages/tools/AIAnalysis").then((m) => ({ default: m.AIAnalysis })),
);
const BacktestEval = lazy(() =>
  import("@/pages/tools/BacktestEval").then((m) => ({ default: m.BacktestEval })),
);
const NewsSearch = lazy(() =>
  import("@/pages/tools/NewsSearch").then((m) => ({ default: m.NewsSearch })),
);
const DailyReview = lazy(() =>
  import("@/pages/tools/MarketReview").then((m) => ({ default: m.MarketReview })),
);
const VibeReview = lazy(() =>
  import("@/pages/tools/VibeReview").then((m) => ({ default: m.VibeReview })),
);
const SectorResearch = lazy(() =>
  import("@/pages/tools/SectorResearch").then((m) => ({ default: m.SectorResearch })),
);
const BacktestWorkbench = lazy(() =>
  import("@/pages/tools/BacktestWorkbench").then((m) => ({ default: m.BacktestWorkbench })),
);
const CandidatePool = lazy(() =>
  import("@/pages/tools/CandidatePool").then((m) => ({ default: m.CandidatePool })),
);
const IntradayWatch = lazy(() =>
  import("@/pages/tools/IntradayWatch").then((m) => ({ default: m.IntradayWatch })),
);
const TechMonitor = lazy(() =>
  import("@/pages/tools/TechMonitor").then((m) => ({ default: m.TechMonitor })),
);
const StockDeepDive = lazy(() =>
  import("@/pages/tools/StockDeepDive").then((m) => ({ default: m.StockDeepDive })),
);
const SentimentIndex = lazy(() =>
  import("@/pages/tools/SentimentIndex").then((m) => ({ default: m.SentimentIndex })),
);
const AuctionSentiment = lazy(() =>
  import("@/pages/tools/AuctionSentiment").then((m) => ({ default: m.AuctionSentiment })),
);
const TgbSignals = lazy(() =>
  import("@/pages/tools/TgbSignals").then((m) => ({ default: m.TgbSignals })),
);
const ShortTermFlow = lazy(() =>
  import("@/pages/tools/ShortTermFlow").then((m) => ({ default: m.ShortTermFlow })),
);
const ScheduledTasks = lazy(() =>
  import("@/pages/ScheduledTasks").then((m) => ({ default: m.ScheduledTasks })),
);
const AuctionBoard = lazy(() =>
  import("@/pages/AuctionBoard").then((m) => ({ default: m.AuctionBoard })),
);
const StockAnalysis = lazy(() =>
  import("@/pages/tools/StockAnalysis").then((m) => ({ default: m.StockAnalysis })),
);
const CzscAnalysis = lazy(() =>
  import("@/pages/tools/CzscAnalysis").then((m) => ({ default: m.CzscAnalysis })),
);
const Gainers = lazy(() =>
  import("@/pages/tools/Gainers").then((m) => ({ default: m.Gainers })),
);
const IntradayAnalysis = lazy(() =>
  import("@/pages/tools/IntradayAnalysis").then((m) => ({ default: m.IntradayAnalysis })),
);
const MarketLadder = lazy(() =>
  import("@/pages/MarketLadder").then((m) => ({ default: m.MarketLadder })),
);
const AttackDirection = lazy(() =>
  import("@/pages/tools/AttackDirection").then((m) => ({ default: m.AttackDirection })),
);
const VolumeRank = lazy(() =>
  import("@/pages/VolumeRank").then((m) => ({ default: m.VolumeRank })),
);
const TradeBoard = lazy(() =>
  import("@/pages/tools/TradeBoard").then((m) => ({ default: m.TradeBoard })),
);
function PageLoader() {
  return (
    <div className="flex h-[60vh] items-center justify-center text-muted-foreground">
      Loading…
    </div>
  );
}

function wrap(Component: ComponentType) {
  return (
    <Suspense fallback={<PageLoader />}>
      <Component />
    </Suspense>
  );
}

export const router = createBrowserRouter([
  {
    element: <Layout />,
    children: [
      { path: "/", element: wrap(Home) },
      { path: "/agent", element: wrap(Agent) },
      { path: "/runtime", element: wrap(Runtime) },
      { path: "/reports", element: wrap(Reports) },
      { path: "/settings", element: wrap(Settings) },
      { path: "/runs/:runId", element: wrap(RunDetail) },
      { path: "/compare", element: wrap(Compare) },
      { path: "/correlation", element: wrap(Correlation) },
      { path: "/alpha-zoo", element: wrap(AlphaZoo) },
      { path: "/alpha-zoo/bench", element: wrap(AlphaZoo) },
      { path: "/alpha-zoo/compare", element: wrap(AlphaZoo) },
      { path: "/alpha-zoo/:alphaId", element: wrap(AlphaZoo) },
      { path: "/overview", element: wrap(Overview) },
      { path: "/tools", element: wrap(Tools) },
      { path: "/workbench", element: wrap(Workbench) },
      { path: "/paper-trading", element: wrap(PaperTrading) },
      { path: "/daily-scan", element: wrap(DailyScan) },
      { path: "/watchlist", element: wrap(Watchlist) },
      { path: "/calc-tools", element: wrap(CalcTools) },
      { path: "/journal", element: wrap(TradeJournal) },
      { path: "/ai-analysis", element: wrap(AIAnalysis) },
      { path: "/backtest-eval", element: wrap(BacktestEval) },
      { path: "/news", element: wrap(NewsSearch) },
      { path: "/daily-review", element: wrap(DailyReview) },
      { path: "/vibe-review", element: wrap(VibeReview) },
      { path: "/sector-research", element: wrap(SectorResearch) },
      { path: "/backtest-workbench", element: wrap(BacktestWorkbench) },
      { path: "/candidate-pool", element: wrap(CandidatePool) },
      { path: "/intraday-watch", element: wrap(IntradayWatch) },
      { path: "/tech-monitor", element: wrap(TechMonitor) },
      { path: "/stock-deep-dive", element: wrap(StockDeepDive) },
      { path: "/sentiment-index", element: wrap(SentimentIndex) },
      { path: "/scheduled-tasks", element: wrap(ScheduledTasks) },
      { path: "/auction-board", element: wrap(AuctionBoard) },
      { path: "/auction-sentiment", element: wrap(AuctionSentiment) },
      { path: "/short-term-flow", element: wrap(ShortTermFlow) },
      { path: "/tgb-signals", element: wrap(TgbSignals) },
      { path: "/stock-analysis", element: wrap(StockAnalysis) },
      { path: "/czsc-analysis", element: wrap(CzscAnalysis) },
      { path: "/market-ladder", element: wrap(MarketLadder) },
      { path: "/attack-direction", element: wrap(AttackDirection) },
      { path: "/volume-rank", element: wrap(VolumeRank) },
      { path: "/gainers", element: wrap(Gainers) },
      { path: "/intraday-analysis", element: wrap(IntradayAnalysis) },
      { path: "/trade-board/:stage", element: wrap(TradeBoard) },
    ],
  },
]);
