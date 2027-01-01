import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';

interface BoundaryState { error: Error | null }

/** Jaring pengaman terakhir: error render tidak jadi layar kosong. */
class ErrorBoundary extends React.Component<{ children: React.ReactNode }, BoundaryState> {
  state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error('Lexosflow error boundary:', error);
  }

  render() {
    if (this.state.error) {
      const en = document.documentElement.lang === 'en';
      return (
        <div className="error-boundary" role="alert">
          <h2>{en ? 'Lexosflow hit a display error' : 'Lexosflow mengalami error tampilan'}</h2>
          <p>
            {en
              ? 'Saved data was not changed by this error. Reload the app; if it keeps happening, note the message below for a bug report.'
              : 'Data yang sudah tersimpan tidak diubah oleh error ini. Muat ulang aplikasi; bila terus terjadi, catat pesan di bawah untuk laporan bug.'}
          </p>
          <pre className="pre-wrap approval-scroll">{this.state.error.message}</pre>
          <button className="btn btn-accent" onClick={() => window.location.reload()}>
            {en ? 'Reload the app' : 'Muat ulang aplikasi'}
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
