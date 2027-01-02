import { useState } from 'react';
import { useAppContext } from '../../context/AppContext';
import type { Drink } from '../../utils/bac';
import { estimateCalories } from '../../utils/bac';

function PresetManager() {
  const { profile, setProfile, presets, removePreset, updatePreset, showToast } = useAppContext();
  const [isOpen, setIsOpen] = useState(false);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editingOriginalName, setEditingOriginalName] = useState<string>('');
  const [tempPreset, setTempPreset] = useState<{ name: string; volume: number | ''; abv: number | ''; calories: number | '' } | null>(null);

  const startEditPreset = (preset: Omit<Drink, 'id' | 'timestamp'>, index: number) => {
    setEditingIndex(index);
    setEditingOriginalName(preset.name || '');
    setTempPreset({
      name: preset.name || '',
      volume: preset.volume,
      abv: preset.abv,
      calories: preset.calories !== undefined ? preset.calories : '',
    });
  };

  const cancelEdit = () => {
    setEditingIndex(null);
    setEditingOriginalName('');
    setTempPreset(null);
  };

  const savePresetEdit = () => {
    if (editingIndex === null || !tempPreset) return;

    const trimmedName = tempPreset.name.trim();
    const vol = Number(tempPreset.volume);
    const abv = Number(tempPreset.abv);

    if (!trimmedName || trimmedName.length > 200) {
      showToast('Preset name is required (max 200 characters).', 'error');
      return;
    }
    if (!Number.isFinite(vol) || vol <= 0 || vol > 10000) {
      showToast('Volume must be between 1 and 10000 ml.', 'error');
      return;
    }
    if (!Number.isFinite(abv) || abv < 0 || abv > 100) {
      showToast('ABV must be between 0% and 100%.', 'error');
      return;
    }

    const duplicate = presets.some(
      (p, idx) => idx !== editingIndex && (p.name || '').trim().toLowerCase() === trimmedName.toLowerCase(),
    );
    if (duplicate) {
      showToast('Another preset already has this name.', 'error');
      return;
    }

    const parsedCalories =
      tempPreset.calories !== '' && Number.isFinite(Number(tempPreset.calories))
        ? Math.max(0, Number(tempPreset.calories))
        : undefined;

    updatePreset(editingOriginalName, {
      name: trimmedName,
      volume: vol,
      abv,
      calories: parsedCalories,
    });
    cancelEdit();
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
          <span>🍹</span> Drink Presets
        </div>
        <span className="chevron">▶</span>
      </button>
      <div className="section-content-wrapper">
        <div className="section-content">
          <div className="section-content-inner">
            <div className="presets-list">
              {presets.length === 0 ? (
                <p className="help-text">No presets saved yet.</p>
              ) : (
                presets.map((preset, index) => (
                  <div key={`${preset.name ?? 'unnamed'}-${index}`} className="preset-item">
                    {editingIndex === index && tempPreset ? (
                      <div className="preset-edit-form">
                        <input
                          type="text"
                          maxLength={200}
                          value={tempPreset.name}
                          onChange={(e) => setTempPreset({ ...tempPreset, name: e.target.value })}
                          placeholder="Name"
                          aria-label="Preset Name"
                        />
                        <div className="side-by-side">
                          <input
                            type="number"
                            min="1"
                            max="10000"
                            value={tempPreset.volume}
                            onChange={(e) =>
                              setTempPreset({ ...tempPreset, volume: e.target.value === '' ? '' : Number(e.target.value) })
                            }
                            placeholder="ml"
                            aria-label="Volume in milliliters"
                          />
                          <input
                            type="number"
                            step="0.1"
                            min="0"
                            max="100"
                            value={tempPreset.abv}
                            onChange={(e) =>
                              setTempPreset({ ...tempPreset, abv: e.target.value === '' ? '' : Number(e.target.value) })
                            }
                            placeholder="%"
                            aria-label="Alcohol by volume percentage"
                          />
                          <input
                            type="number"
                            min="0"
                            max="10000"
                            value={tempPreset.calories}
                            onChange={(e) => {
                              const val = e.target.value;
                              setTempPreset({ ...tempPreset, calories: val === '' ? '' : Number(val) });
                            }}
                            placeholder={`kcal (${estimateCalories(Number(tempPreset.volume) || 0, Number(tempPreset.abv) || 0)})`}
                            aria-label="Calories in kcal"
                          />
                        </div>
                        <div className="edit-actions">
                          <button type="button" className="btn btn-primary" onClick={savePresetEdit}>Save</button>
                          <button type="button" className="btn text-btn" onClick={cancelEdit}>Cancel</button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="preset-info">
                          <strong>{preset.name}</strong>
                          <span>{preset.volume}ml • {preset.abv}%{preset.calories ? ` • ${preset.calories} kcal` : ''}</span>
                        </div>
                        <div className="preset-actions">
                          <button
                            type="button"
                            className="edit-preset-btn"
                            onClick={() => startEditPreset(preset, index)}
                            title="Edit Preset"
                            aria-label={`Edit ${preset.name || 'preset'}`}
                          >
                            ✎
                          </button>
                          <button
                            type="button"
                            className="remove-preset-btn"
                            onClick={() => removePreset(preset.name ?? '')}
                            title="Remove Preset"
                            aria-label={`Remove ${preset.name || 'preset'}`}
                          >
                            ✕
                          </button>
                          <button
                            type="button"
                            className="set-quick-drink-btn"
                            onClick={() => {
                              if (!preset.name) return;
                              setProfile({
                                ...profile,
                                quickDrink: {
                                  name: preset.name,
                                  volume: preset.volume,
                                  abv: preset.abv,
                                  calories: preset.calories,
                                },
                              });
                            }}
                            title={profile.quickDrink?.name === preset.name ? 'Current Quick Drink' : 'Set as Quick Drink'}
                            aria-label={`Set ${preset.name || 'preset'} as quick drink`}
                          >
                            {profile.quickDrink?.name === preset.name ? '★' : '☆'}
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                ))
              )}
            </div>
            <p className="help-text">Manage your saved drink templates. You can always add more from the &ldquo;Add Drink&rdquo; menu.</p>
          </div>
        </div>
      </div>
    </div>
  );
}

export default PresetManager;
