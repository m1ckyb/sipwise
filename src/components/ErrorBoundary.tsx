import { Component, type ReactNode, type ErrorInfo } from 'react';
import logger from '../utils/logger';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    error: null,
  };

  public static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    logger.error(`[UI Crash] ${error.message}`, { componentStack: errorInfo.componentStack }, error.stack);
  }

  public handleReset = () => {
    this.setState({ hasError: false, error: null });
    window.location.reload();
  };

  public handleClearLocalData = () => {
    try {
      [
        'sipwise_profile',
        'sipwise_drinks',
        'sipwise_presets',
        'sipwise_inventory',
        'sipwise_last_synced',
        'sipwise_last_sober_notified_time',
      ].forEach((k) => localStorage.removeItem(k));
    } catch {
      // ignore storage access failure
    }
    this.handleReset();
  };

  public render() {
    if (this.state.hasError) {
      return (
        <div
          style={{
            padding: '2rem',
            margin: '2rem auto',
            maxWidth: '500px',
            textAlign: 'center',
            backgroundColor: '#1e1e1e',
            color: '#fff',
            borderRadius: '12px',
            border: '1px solid #ff5252',
          }}
        >
          <h2>⚠️ Something went wrong</h2>
          <p style={{ opacity: 0.8, fontSize: '0.9rem', marginBottom: '1.5rem' }}>
            {import.meta.env.PROD
              ? 'An unexpected application error occurred. Reloading usually resolves this.'
              : this.state.error?.message || 'An unexpected application error occurred.'}
          </p>
          <div style={{ display: 'flex', gap: '0.75rem', justifyContent: 'center', flexWrap: 'wrap' }}>
            <button
              onClick={this.handleReset}
              style={{
                padding: '0.6rem 1.2rem',
                backgroundColor: '#0070f3',
                color: '#fff',
                border: 'none',
                borderRadius: '6px',
                cursor: 'pointer',
                fontWeight: 'bold',
              }}
            >
              Reload Application
            </button>
            <button
              onClick={this.handleClearLocalData}
              style={{
                padding: '0.6rem 1.2rem',
                backgroundColor: 'transparent',
                color: '#ff8a80',
                border: '1px solid #ff5252',
                borderRadius: '6px',
                cursor: 'pointer',
                fontWeight: 'bold',
              }}
            >
              Reset Local Data
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

export default ErrorBoundary;
