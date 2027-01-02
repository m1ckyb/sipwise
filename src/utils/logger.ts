/**
 * SipWise Structured Telemetry & Observability Logger
 */
import { supabase } from './supabase';
import { isLocalMode } from './mode';
import { apiPost } from './api';

export interface LogPayload {
  message: string;
  level: 'info' | 'warn' | 'error';
  timestamp: string;
  context?: Record<string, unknown>;
}

function redactString(str: string): string {
  return str
    .replace(/bearer\s+[^\s"',;]+/gi, 'Bearer [REDACTED]')
    .replace(/(password|token|key|secret|auth|credential|email)["'\s]*[:=]["'\s]*([^\s"',;]+)/gi, '$1="[REDACTED]"')
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[REDACTED_EMAIL]');
}

function redactObject(obj: Record<string, unknown>, depth = 0): Record<string, unknown> {
  if (depth > 5) return { truncated: true };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    const lk = k.toLowerCase();
    if (
      lk.includes('password') ||
      lk.includes('token') ||
      lk.includes('key') ||
      lk.includes('secret') ||
      lk.includes('auth') ||
      lk.includes('email')
    ) {
      out[k] = '[REDACTED]';
    } else if (typeof v === 'string') {
      out[k] = redactString(v);
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = redactObject(v as Record<string, unknown>, depth + 1);
    } else {
      out[k] = v;
    }
  }
  return out;
}

class Logger {
  private log(level: 'info' | 'warn' | 'error', message: string, context?: Record<string, unknown>, stackTrace?: string) {
    const safeMessage = redactString(message);
    const safeContext = context ? redactObject(context) : undefined;
    const rawStack = stackTrace || (typeof context?.stack === 'string' ? context.stack : undefined);
    const safeStack = rawStack ? redactString(rawStack) : undefined;

    const payload: LogPayload = {
      message: safeMessage,
      level,
      timestamp: new Date().toISOString(),
      ...(safeContext && { context: safeContext }),
    };

    if (level === 'error') {
      console.error(JSON.stringify(payload));
      try {
        if (isLocalMode) {
          void apiPost('/api/v1/logs', {
            error_message: safeMessage.slice(0, 500),
            ...(safeStack ? { stack_trace: safeStack.slice(0, 4096) } : {}),
            source: 'frontend',
            ...(safeContext ? { context: safeContext } : {}),
          }).catch(() => {});
        } else {
          void supabase.auth.getSession().then(({ data: { session } }) => {
            return supabase.from('error_logs').insert({
              user_id: session?.user?.id ?? null,
              error_message: safeMessage.slice(0, 500),
              stack_trace: safeStack ? safeStack.slice(0, 4096) : null,
              source: 'frontend',
              context: safeContext ?? null,
            });
          }).catch(() => {});
        }
      } catch {
        // Ignore logging failures to prevent cascading errors
      }
    } else if (level === 'warn') {
      console.warn(JSON.stringify(payload));
    } else {
      console.log(JSON.stringify(payload));
    }
  }

  public info(message: string, context?: Record<string, unknown>) {
    this.log('info', message, context);
  }

  public warn(message: string, context?: Record<string, unknown>) {
    this.log('warn', message, context);
  }

  public error(message: string, context?: Record<string, unknown>, stackTrace?: string) {
    this.log('error', message, context, stackTrace);
  }
}

export const logger = new Logger();
export default logger;
