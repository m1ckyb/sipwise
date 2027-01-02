import { useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { useAppContext } from '../../context/AppContext';
import { calculateWidmarkR } from '../../utils/bac';

type NumericField = 'weight' | 'height' | 'age' | 'shotSize';

const BOUNDS: Record<NumericField, { min: number; max: number }> = {
  weight: { min: 20, max: 400 },
  height: { min: 50, max: 250 },
  age: { min: 1, max: 120 },
  shotSize: { min: 1, max: 500 },
};

function BodyMetricsForm() {
  const { profile, setProfile } = useAppContext();
  const [isOpen, setIsOpen] = useState(true);
  const [drafts, setDrafts] = useState<Partial<Record<NumericField, string>>>({});

  const getFieldValue = (field: NumericField): string => {
    if (drafts[field] !== undefined) return drafts[field];
    const current = field === 'shotSize' ? (profile.shotSize ?? 30) : profile[field];
    return String(current);
  };

  const handleSelectChange = (e: ChangeEvent<HTMLSelectElement>) => {
    const { name, value } = e.target;
    setProfile({ ...profile, [name]: value });
  };

  const handleNumericDraftChange = (field: NumericField, value: string) => {
    setDrafts((prev) => ({ ...prev, [field]: value }));
  };

  const commitNumericField = (field: NumericField) => {
    const raw = (drafts[field] ?? '').trim();
    setDrafts((prev) => {
      const next = { ...prev };
      delete next[field];
      return next;
    });
    if (!raw) return;
    const numVal = Number(raw);
    const { min, max } = BOUNDS[field];
    if (!Number.isFinite(numVal) || numVal <= 0) return;
    const clamped = Math.max(min, Math.min(max, numVal));
    setProfile({ ...profile, [field]: clamped });
  };

  const handleKeyDown = (field: NumericField) => (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      commitNumericField(field);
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
          <span>👤</span> Body Metrics
        </div>
        <span className="chevron">▶</span>
      </button>
      <div className="section-content-wrapper">
        <div className="section-content">
          <div className="section-content-inner">
            <div className="form-group">
              <label htmlFor="body-metric-gender">Gender</label>
              <div className="select-wrapper">
                <select
                  id="body-metric-gender"
                  name="gender"
                  value={profile.gender}
                  onChange={handleSelectChange}
                >
                  <option value="male">Male</option>
                  <option value="female">Female</option>
                </select>
              </div>
              <p className="help-text">Biological sex affects the body water ratio (r) used in calculations.</p>
            </div>

            <div className="form-group">
              <label htmlFor="body-metric-weight">Weight (kg)</label>
              <input
                id="body-metric-weight"
                type="number"
                name="weight"
                min={BOUNDS.weight.min}
                max={BOUNDS.weight.max}
                value={getFieldValue('weight')}
                onChange={(e) => handleNumericDraftChange('weight', e.target.value)}
                onBlur={() => commitNumericField('weight')}
                onKeyDown={handleKeyDown('weight')}
              />
              <p className="help-text">Alcohol concentration is inversely proportional to body weight.</p>
            </div>

            <div className="form-group">
              <label htmlFor="body-metric-height">Height (cm)</label>
              <input
                id="body-metric-height"
                type="number"
                name="height"
                min={BOUNDS.height.min}
                max={BOUNDS.height.max}
                value={getFieldValue('height')}
                onChange={(e) => handleNumericDraftChange('height', e.target.value)}
                onBlur={() => commitNumericField('height')}
                onKeyDown={handleKeyDown('height')}
              />
            </div>

            <div className="form-group">
              <label htmlFor="body-metric-age">Age (years)</label>
              <input
                id="body-metric-age"
                type="number"
                name="age"
                min={BOUNDS.age.min}
                max={BOUNDS.age.max}
                value={getFieldValue('age')}
                onChange={(e) => handleNumericDraftChange('age', e.target.value)}
                onBlur={() => commitNumericField('age')}
                onKeyDown={handleKeyDown('age')}
              />
              <p className="help-text">Height and Age are used by the Watson formula to calculate your body water ratio (r) more accurately.</p>
            </div>

            <div className="info-box">
              <span className="label">Current Body Water Ratio (r)</span>
              <strong className="r-value">{calculateWidmarkR(profile).toFixed(3)}</strong>
            </div>

            <div className="form-group">
              <label htmlFor="body-metric-displayUnit">Display Unit</label>
              <div className="select-wrapper">
                <select
                  id="body-metric-displayUnit"
                  name="displayUnit"
                  value={profile.displayUnit}
                  onChange={handleSelectChange}
                >
                  <option value="%">% (Percentage, e.g. 0.050%)</option>
                  <option value="‰">‰ (Per Mille, e.g. 0.50‰)</option>
                </select>
              </div>
              <p className="help-text">Choose how BAC values are displayed throughout the app.</p>
            </div>

            <div className="form-group">
              <label htmlFor="body-metric-shotSize">Standard Shot Size (ml)</label>
              <input
                id="body-metric-shotSize"
                type="number"
                name="shotSize"
                min={BOUNDS.shotSize.min}
                max={BOUNDS.shotSize.max}
                value={getFieldValue('shotSize')}
                onChange={(e) => handleNumericDraftChange('shotSize', e.target.value)}
                onBlur={() => commitNumericField('shotSize')}
                onKeyDown={handleKeyDown('shotSize')}
              />
              <p className="help-text">Standard shot volume in milliliters used for calculating shot counts in stock and logs (defaults to 30ml).</p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export default BodyMetricsForm;
