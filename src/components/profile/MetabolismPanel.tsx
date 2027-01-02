import { useState, type KeyboardEvent } from 'react';
import { useAppContext } from '../../context/AppContext';

function MetabolismPanel() {
  const { profile, setProfile } = useAppContext();
  const [isOpen, setIsOpen] = useState(false);
  const [rateDraft, setRateDraft] = useState<string | null>(null);

  const displayedRate = profile.displayUnit === '‰' ? profile.metabolismRate * 10 : profile.metabolismRate;
  const inputValue = rateDraft ?? String(Number(displayedRate.toFixed(4)));

  const commitRate = () => {
    if (rateDraft === null) return;
    const raw = rateDraft.trim();
    setRateDraft(null);
    if (!raw) return;
    const val = Number(raw);
    if (!Number.isFinite(val) || val <= 0) return;
    const normalized = profile.displayUnit === '‰' ? val / 10 : val;
    const clamped = Math.min(Math.max(normalized, 0.005), 0.04);
    setProfile({ ...profile, metabolismRate: clamped });
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      commitRate();
      e.currentTarget.blur();
    }
  };

  return (
    <div className={`form-section ${isOpen ? 'open' : 'collapsed'}`}>
      <button
        type="button"
        className="section-title-btn"
        onClick={() => setIsOpen(!isOpen)}
        aria-expanded={isOpen}
      >
        <div className="section-title">
          <span>⚡</span> Metabolism
        </div>
        <span className="chevron">▶</span>
      </button>
      <div className="section-content-wrapper">
        <div className="section-content">
          <div className="section-content-inner">
            <div className="form-group">
              <label htmlFor="metabolism-rate-input">Metabolism Rate ({profile.displayUnit}/hr)</label>
              <input
                id="metabolism-rate-input"
                type="number"
                name="metabolismRate"
                step="0.001"
                min={profile.displayUnit === '‰' ? 0.05 : 0.005}
                max={profile.displayUnit === '‰' ? 0.40 : 0.040}
                value={inputValue}
                onChange={(e) => setRateDraft(e.target.value)}
                onBlur={commitRate}
                onKeyDown={handleKeyDown}
              />
              <p className="help-text">
                Standard average is {profile.displayUnit === '‰' ? '0.15' : '0.015'}.
                Adjust if you know you metabolize faster or slower.
              </p>
            </div>

            <div className="form-group" style={{ marginTop: '1rem' }}>
              <label htmlFor="absorption-model-select">Absorption Model</label>
              <select
                id="absorption-model-select"
                value={profile.absorptionModel || 'instant'}
                onChange={(e) => {
                  setProfile({
                    ...profile,
                    absorptionModel: e.target.value as 'instant' | 'physiological',
                  });
                }}
              >
                <option value="instant">Instant Absorption (Standard Widmark)</option>
                <option value="physiological">Physiological GI Ramp (30-min Absorption Lag)</option>
              </select>
              <p className="help-text">
                Physiological model simulates 30-minute gastrointestinal tract alcohol absorption.
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export default MetabolismPanel;
