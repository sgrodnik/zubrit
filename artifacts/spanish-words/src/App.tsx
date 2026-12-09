import { Switch, Route, Router as WouterRouter } from "wouter";
import { useHashLocation } from "wouter/use-hash-location";
import VocabPage from "@/pages/VocabPage";
import NotFound from "@/pages/not-found";

function Router() {
  return (
    <Switch>
      <Route path="/lesson/:lessonId" component={VocabPage} />
      <Route path="/" component={VocabPage} />
      <Route component={NotFound} />
    </Switch>
  );
}

function App() {
  return (
    <WouterRouter hook={useHashLocation}>
      <Router />
    </WouterRouter>
  );
}

export default App;
