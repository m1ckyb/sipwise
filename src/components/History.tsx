import { useState, useEffect, useMemo, useCallback } from 'react';
import { useAppContext } from '../context/AppContext';
import { groupIntoSessions, formatBAC, estimateCalories } from '../utils/bac';
import type { Drink } from '../utils/bac';
import BACGraph from './BACGraph';
import ConfirmModal from './ConfirmModal';

function History({ onEditClick }: { onEditClick: (drink: Drink) => void }) {
  const { drinks, profile, removeDrink, clearHistory } = useAppContext();
  const [expandedSession, setExpandedSession] = useState<string | null>(null);
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  const [visibleCount, setVisibleCount] = useState(10);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    const refresh = () => setNow(Date.now());
    const interval = setInterval(refresh, 5 * 60_000);
    const onVis = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);

  const sessions = useMemo(() => groupIntoSessions(drinks, profile), [drinks, profile]);
  const visibleSessions = useMemo(() => sessions.slice(0, visibleCount), [sessions, visibleCount]);

  const { totalDrinks, totalAlcohol, totalStandardDrinks, weeksElapsed, totalCalories, highestBAC } = useMemo(() => {
    const td = drinks.length;
    const ta = sessions.reduce((sum, s) => sum + s.totalAlcoholGrams, 0);
    const tsd = ta / 10;
    const firstDrinkTime = drinks.reduce((min, d) => (Number.isFinite(d.timestamp) && d.timestamp < min ? d.timestamp : min), now);
    const msInWeek = 7 * 24 * 3_600_000;
    const we = Math.max(1, (now - firstDrinkTime) / msInWeek);
    const tc = drinks.reduce((sum, d) => sum + (d.calories !== undefined ? d.calories : estimateCalories(d.volume, d.abv)), 0);
    const hb = sessions.reduce((max, s) => (s.peakBAC > max ? s.peakBAC : max), 0);
    return { totalDrinks: td, totalAlcohol: ta, totalStandardDrinks: tsd, weeksElapsed: we, totalCalories: tc, highestBAC: hb };
  }, [drinks, sessions, now]);

  const avgWeeklyDrinksCount = totalDrinks / weeksElapsed;
  const avgWeeklyStandardDrinks = totalStandardDrinks / weeksElapsed;
  const avgWeeklyAlcohol = totalAlcohol / weeksElapsed;
  const avgWeeklyCalories = totalCalories / weeksElapsed;
  const avgDrinksPerSession = sessions.length > 0 ? totalDrinks / sessions.length : 0;
  const avgStandardDrinksPerSession = sessions.length > 0 ? totalStandardDrinks / sessions.length : 0;

  const formatDate = (ts: number) =>
    new Date(ts).toLocaleDateString([], {
      weekday: 'long',
      month: 'short',
      day: 'numeric',
    });

  const formatTime = (ts: number) =>
    new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  const toggleSession = useCallback((sessionId: string) => {
    setExpandedSession((prev) => (prev === sessionId ? null : sessionId));
  }, []);

  return (
    <div className="history">
      <ConfirmModal
        isOpen={showClearConfirm}
        title="Clear All History"
        message="Are you sure you want to permanently delete all drink history? This cannot be undone."
        confirmLabel="Yes, clear all"
        danger={true}
        onConfirm={() => {
          clearHistory();
          setShowClearConfirm(false);
        }}
        onCancel={() => setShowClearConfirm(false)}
      />

      {drinks.length > 0 && (
        <div className="card stats-card" style={{ marginBottom: 'var(--spacing-md)' }}>
          <h2 style={{ fontSize: '1.2rem', marginBottom: 'var(--spacing-sm)' }}>All-Time Stats</h2>
          <div className="stats-grid">
            <div className="stat-item">
              <span className="label">Total Drinks</span>
              <strong>{totalDrinks} <small>({totalStandardDrinks.toFixed(1)} std)</small></strong>
            </div>
            <div className="stat-item">
              <span className="label">Avg Weekly Drinks</span>
              <strong>{avgWeeklyDrinksCount.toFixed(1)} <small>({avgWeeklyStandardDrinks.toFixed(1)} std)</small></strong>
            </div>
            <div className="stat-item">
              <span className="label">Total Alcohol</span>
              <strong>{totalAlcohol.toFixed(1)}g</strong>
            </div>
            <div className="stat-item">
              <span className="label">Avg Wkly Alcohol</span>
              <strong>{avgWeeklyAlcohol.toFixed(1)}g</strong>
            </div>
            <div className="stat-item">
              <span className="label">Total Calories</span>
              <strong>{totalCalories} kcal</strong>
            </div>
            <div className="stat-item">
              <span className="label">Avg Wkly Calories</span>
              <strong>{avgWeeklyCalories.toFixed(0)} kcal</strong>
            </div>
            <div className="stat-item">
              <span className="label">Highest Recorded BAC</span>
              <strong style={{ color: 'var(--danger)' }}>{formatBAC(highestBAC, profile.displayUnit)}{profile.displayUnit}</strong>
            </div>
            <div className="stat-item">
              <span className="label">Avg Drinks / Session</span>
              <strong>{avgDrinksPerSession.toFixed(1)} <small>({avgStandardDrinksPerSession.toFixed(1)} std)</small></strong>
            </div>
          </div>
        </div>
      )}

      <div className="history-header">
        <h2>Sessions</h2>
        {drinks.length > 0 && (
          <button type="button" className="clear-btn" onClick={() => setShowClearConfirm(true)}>Clear All</button>
        )}
      </div>

      {sessions.length === 0 ? (
        <div className="empty-state card">
          <p>No drinking sessions recorded yet.</p>
        </div>
      ) : (
        <div className="sessions-list">
          {visibleSessions.map((session) => {
            const sessionCalories = session.drinks.reduce(
              (sum, d) => sum + (d.calories !== undefined ? d.calories : estimateCalories(d.volume, d.abv)),
              0,
            );
            const isExpanded = expandedSession === session.id;
            return (
              <div key={session.id} className="session-card card">
                <button
                  type="button"
                  className="session-summary"
                  onClick={() => toggleSession(session.id)}
                  aria-expanded={isExpanded}
                  style={{ width: '100%', background: 'transparent', border: 'none', color: 'inherit', textAlign: 'left' }}
                >
                  <div className="session-main-info">
                    <strong>{formatDate(session.startTime)}</strong>
                    <span className="session-time-range">
                      {formatTime(session.startTime)} — {formatTime(session.drinks[0].timestamp)}
                    </span>
                  </div>
                  <div className="session-stats-brief">
                    <div className="stat">
                      <span className="label">Peak</span>
                      <span className="value">{formatBAC(session.peakBAC, profile.displayUnit)}{profile.displayUnit}</span>
                    </div>
                    <div className="stat">
                      <span className="label">Drinks</span>
                      <span className="value">{session.drinks.length}</span>
                    </div>
                    <div className="stat">
                      <span className="label">Total</span>
                      <span className="value">{session.totalAlcoholGrams.toFixed(1)}g</span>
                    </div>
                    <div className="stat">
                      <span className="label">Calories</span>
                      <span className="value">{sessionCalories} kcal</span>
                    </div>
                    <div className="expand-icon" aria-hidden="true">{isExpanded ? '−' : '+'}</div>
                  </div>
                </button>

                {isExpanded && (
                  <div className="session-details">
                    <BACGraph
                      drinks={session.drinks}
                      profile={profile}
                      now={session.endTime}
                      showNowLine={false}
                      title="Session BAC Curve"
                      minimal={true}
                    />
                    <div className="drinks-list">
                      {session.drinks.map((drink) => (
                        <div key={drink.id} className="drink-item">
                          <div className="drink-info">
                            <span className="time">{formatTime(drink.timestamp)}</span>
                            <strong>{drink.name || 'Drink'}</strong>
                            <span className="details">
                              {drink.volume}ml • {drink.abv}% • {drink.calories !== undefined ? drink.calories : estimateCalories(drink.volume, drink.abv)} kcal
                            </span>
                          </div>
                          <div className="drink-actions">
                            <button type="button" className="edit-btn" onClick={() => onEditClick(drink)} aria-label={`Edit ${drink.name || 'drink'}`}>
                              ✎
                            </button>
                            <button type="button" className="delete-btn" onClick={() => removeDrink(drink.id)} aria-label={`Delete ${drink.name || 'drink'}`}>
                              &times;
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
          {visibleCount < sessions.length && (
            <button type="button" className="load-more-btn" onClick={() => setVisibleCount((prev) => prev + 10)}>
              Show More ({sessions.length - visibleCount} remaining)
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export default History;
