import { Component, type ReactNode } from "react";
import { Footer, TopBar } from "./chrome";

/**
 * Keeps one project's failure on its own page: if a page (or the code it loads) breaks, the rest of the site still
 * works, and this page says so instead of going blank.
 */
export class Guard extends Component<{ name: string; children: ReactNode }, { failed: string | null }> {
  state = { failed: null as string | null };
  static getDerivedStateFromError(e: unknown) {
    return { failed: e instanceof Error ? e.message.split("\n")[0] : String(e) };
  }
  componentDidCatch(e: unknown) {
    console.error(`${this.props.name} page:`, e);
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="wrap">
        <TopBar />
        <div className="panel" style={{ marginTop: 24 }}>
          <h2 style={{ marginTop: 0 }}>{this.props.name} is unavailable right now</h2>
          <p className="muted small">The rest of the site is unaffected. Your private balance is safe; try again in a moment.</p>
          <p className="err small">{this.state.failed}</p>
          <a className="btn" href="/">All projects</a>
        </div>
        <Footer />
      </div>
    );
  }
}
