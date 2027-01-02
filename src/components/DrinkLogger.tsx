import { useState, useEffect, type FormEvent } from 'react';
import { useAppContext } from '../context/AppContext';
import type { Drink } from '../utils/bac';
import { estimateCalories } from '../utils/bac';

interface DrinkLoggerProps {
  isOpen: boolean;
  onClose: () => void;
  editDrink?: Drink;
}

function resolveTimestamp(ts: number): number {
  return Number.isFinite(ts) && ts > 0 ? ts : Date.now();
}

function DrinkLogger({ isOpen, onClose, editDrink }: DrinkLoggerProps) {
  const { presets, logDrinkWithInventory, addPreset, updateDrink, inventory, profile, showToast } = useAppContext();
  const isEditing = !!editDrink;

  const isInventoryMode = profile.appMode === 'inventory';
  const hasStock = inventory && inventory.length > 0;
  const defaultShot = profile.shotSize ?? 30;

  const [activeTab, setActiveTab] = useState<'stock' | 'custom'>(
    isInventoryMode && hasStock && !isEditing ? 'stock' : 'custom',
  );
  const [isCustom, setIsCustom] = useState(isEditing);
  const [selectedItemId, setSelectedItemId] = useState<string>(() => (hasStock ? inventory[0].id : ''));

  const selectedItem = inventory.find((item) => item.id === selectedItemId) || (hasStock ? inventory[0] : null);

  const [stockVolume, setStockVolume] = useState<number | ''>(() => {
    if (!selectedItem) return defaultShot;
    return selectedItem.type === 'container' ? defaultShot : selectedItem.unitVolume;
  });

  const [customDrink, setCustomDrink] = useState<{ name: string; volume: number; abv: number; calories: number | '' }>(() =>
    isEditing && editDrink
      ? {
          name: editDrink.name || '',
          volume: editDrink.volume,
          abv: editDrink.abv,
          calories: editDrink.calories !== undefined ? editDrink.calories : '',
        }
      : { name: '', volume: 330, abv: 5, calories: '' },
  );

  const [saveAsPreset, setSaveAsPreset] = useState(false);
  const [timestamp, setTimestamp] = useState(() => (isEditing && editDrink ? editDrink.timestamp : Date.now()));

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;
  const formKey = isEditing && editDrink ? editDrink.id : 'new';

  const toLocalISO = (ts: number) => {
    if (!Number.isFinite(ts)) return '';
    const date = new Date(ts);
    const offset = date.getTimezoneOffset();
    const localDate = new Date(date.getTime() - offset * 60 * 1000);
    return localDate.toISOString().slice(0, 16);
  };

  const setOffset = (minutes: number) => {
    setTimestamp(Date.now() - minutes * 60 * 1000);
  };

  const handleAddPreset = (preset: Omit<Drink, 'id' | 'timestamp'>) => {
    logDrinkWithInventory({ ...preset, timestamp: resolveTimestamp(timestamp) });
    onClose();
  };

  const handleCustomizePreset = (preset: Omit<Drink, 'id' | 'timestamp'>) => {
    setIsCustom(true);
    setCustomDrink({
      name: preset.name || '',
      volume: preset.volume,
      abv: preset.abv,
      calories: preset.calories !== undefined ? preset.calories : '',
    });
  };

  const handleAddCustom = (e: FormEvent) => {
    e.preventDefault();
    const trimmedName = customDrink.name.trim();
    if (!trimmedName || !Number.isFinite(customDrink.volume) || customDrink.volume <= 0 || !Number.isFinite(customDrink.abv) || customDrink.abv < 0 || customDrink.abv > 100) {
      showToast('Please enter valid drink details.', 'error');
      return;
    }

    const parsedCalories = customDrink.calories !== '' && Number.isFinite(Number(customDrink.calories))
      ? Math.max(0, Number(customDrink.calories))
      : undefined;
    const finalDrink = {
      name: trimmedName,
      volume: customDrink.volume,
      abv: customDrink.abv,
      calories: parsedCalories,
    };

    if (editDrink) {
      updateDrink(editDrink.id, { ...finalDrink, timestamp: resolveTimestamp(timestamp) });
    } else {
      logDrinkWithInventory({ ...finalDrink, timestamp: resolveTimestamp(timestamp) });
      if (saveAsPreset) {
        addPreset(finalDrink);
      }
    }
    setIsCustom(false);
    setSaveAsPreset(false);
    onClose();
  };

  const handleAddFromStock = (e: FormEvent) => {
    e.preventDefault();
    if (!selectedItem || !stockVolume || Number(stockVolume) <= 0) return;

    const volume = Number(stockVolume);
    const finalCalories = selectedItem.calories
      ? Math.round((selectedItem.calories * volume) / selectedItem.unitVolume)
      : estimateCalories(volume, selectedItem.abv);

    logDrinkWithInventory({
      name: selectedItem.name,
      volume,
      abv: selectedItem.abv,
      calories: finalCalories,
      timestamp: resolveTimestamp(timestamp),
      inventoryItemId: selectedItem.id,
    });

    onClose();
  };

  const handleInventorySelectChange = (id: string) => {
    setSelectedItemId(id);
    const item = inventory.find((i) => i.id === id);
    if (item) {
      setStockVolume(item.type === 'container' ? defaultShot : item.unitVolume);
    }
  };

  return (
    <div className="modal-overlay" role="dialog" aria-modal="true" aria-labelledby="drink-logger-title" onClick={onClose}>
      <div className="modal-content card" key={formKey} onClick={(e) => e.stopPropagation()}>
        <h2 id="drink-logger-title">{editDrink ? 'Edit Drink' : 'Add Drink'}</h2>

        <div className="time-selector">
          <label htmlFor="drink-consumption-time">Time of Consumption</label>
          <div className="quick-offsets">
            <button type="button" onClick={() => setTimestamp(Date.now())}>Now</button>
            <button type="button" onClick={() => setOffset(30)}>-30m</button>
            <button type="button" onClick={() => setOffset(60)}>-1h</button>
            <button type="button" onClick={() => setOffset(120)}>-2h</button>
          </div>
          <input
            id="drink-consumption-time"
            type="datetime-local"
            value={toLocalISO(timestamp)}
            onChange={(e) => {
              const parsed = new Date(e.target.value).getTime();
              if (Number.isFinite(parsed) && parsed > 0) {
                setTimestamp(parsed);
              }
            }}
          />
        </div>

        {isInventoryMode && !isEditing && (
          <div className="tab-buttons" style={{ display: 'flex', gap: 'var(--spacing-sm)', marginBottom: 'var(--spacing-md)' }}>
            <button
              type="button"
              className={activeTab === 'stock' ? 'primary-btn' : ''}
              style={{ flex: 1, opacity: activeTab === 'stock' ? 1 : 0.6 }}
              onClick={() => setActiveTab('stock')}
              disabled={!hasStock}
            >
              From Stock
            </button>
            <button
              type="button"
              className={activeTab === 'custom' ? 'primary-btn' : ''}
              style={{ flex: 1, opacity: activeTab === 'custom' ? 1 : 0.6 }}
              onClick={() => setActiveTab('custom')}
            >
              Presets & Custom
            </button>
          </div>
        )}

        {activeTab === 'stock' && hasStock && !isEditing ? (
          <form onSubmit={handleAddFromStock} className="custom-form">
            <div className="form-group">
              <label htmlFor="logger-stock-item">Select Stock Item</label>
              <div className="select-wrapper">
                <select
                  id="logger-stock-item"
                  value={selectedItemId}
                  onChange={(e) => handleInventorySelectChange(e.target.value)}
                >
                  {inventory.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name} ({item.quantity} {item.type === 'container' ? 'unopened' : 'units'} left)
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {selectedItem && (
              <div className="card" style={{ background: 'rgba(255,255,255,0.02)', padding: 'var(--spacing-sm)', border: '1px solid rgba(255,255,255,0.05)' }}>
                <p style={{ margin: 0, fontSize: '0.9rem' }}>
                  <strong>ABV:</strong> {selectedItem.abv}% • <strong>Unit:</strong> {selectedItem.unitVolume}ml
                </p>
                {selectedItem.type === 'container' && (
                  <p style={{ margin: '4px 0 0 0', fontSize: '0.85rem', opacity: 0.8 }}>
                    Current bottle: {selectedItem.remainingVolume}ml left ({(selectedItem.remainingVolume / defaultShot).toFixed(1).replace(/\.0$/, '')} shots)
                  </p>
                )}
              </div>
            )}

            {selectedItem && selectedItem.type === 'container' ? (
              <div className="form-group">
                <label htmlFor="stock-volume-input">Volume to Consume (ml)</label>
                <div className="quick-offsets" style={{ marginBottom: 'var(--spacing-sm)' }}>
                  <button type="button" onClick={() => setStockVolume(defaultShot)}>Single Shot ({defaultShot}ml)</button>
                  <button type="button" onClick={() => setStockVolume(45)}>Shot/Nip (45ml)</button>
                  <button type="button" onClick={() => setStockVolume(150)}>Glass (150ml)</button>
                  <button type="button" onClick={() => setStockVolume(selectedItem.unitVolume)}>Full Bottle ({selectedItem.unitVolume}ml)</button>
                </div>
                <input
                  id="stock-volume-input"
                  type="number"
                  min="1"
                  max="5000"
                  value={stockVolume}
                  onChange={(e) => setStockVolume(e.target.value === '' ? '' : Number(e.target.value))}
                  required
                />
              </div>
            ) : (
              selectedItem && (
                <div className="form-group">
                  <label htmlFor="stock-volume-input">Volume to Consume (ml)</label>
                  <div className="quick-offsets" style={{ marginBottom: 'var(--spacing-sm)' }}>
                    <button type="button" onClick={() => setStockVolume(selectedItem.unitVolume)}>1 Unit ({selectedItem.unitVolume}ml)</button>
                    <button type="button" onClick={() => setStockVolume(selectedItem.unitVolume * 2)}>2 Units ({selectedItem.unitVolume * 2}ml)</button>
                  </div>
                  <input
                    id="stock-volume-input"
                    type="number"
                    min="1"
                    max="5000"
                    value={stockVolume}
                    onChange={(e) => setStockVolume(e.target.value === '' ? '' : Number(e.target.value))}
                    required
                  />
                </div>
              )
            )}

            <div className="form-actions" style={{ marginTop: 'var(--spacing-md)' }}>
              <button type="button" onClick={onClose}>Cancel</button>
              <button type="submit" className="primary-btn">Log & Deduct</button>
            </div>
          </form>
        ) : (
          <>
            {!isCustom ? (
              <div className="presets-grid">
                {presets.map((p) => (
                  <div key={`${p.name}-${p.volume}-${p.abv}`} className="preset-row">
                    <button type="button" className="preset-btn" onClick={() => handleAddPreset(p)}>
                      <strong>{p.name}</strong>
                      <span>{p.volume}ml • {p.abv}%{p.calories ? ` • ${p.calories} kcal` : ''}</span>
                    </button>
                    <button
                      type="button"
                      className="preset-edit-btn"
                      onClick={() => handleCustomizePreset(p)}
                      title="Customize before logging"
                      aria-label={`Customize ${p.name || 'preset'}`}
                    >
                      ✎
                    </button>
                  </div>
                ))}
                <button type="button" className="preset-btn-standalone" onClick={() => setIsCustom(true)}>
                  Custom...
                </button>
              </div>
            ) : (
              <form onSubmit={handleAddCustom} className="custom-form">
                <div className="form-group">
                  <label htmlFor="custom-drink-name">Name</label>
                  <input
                    id="custom-drink-name"
                    type="text"
                    maxLength={200}
                    value={customDrink.name}
                    onChange={(e) => setCustomDrink({ ...customDrink, name: e.target.value })}
                    placeholder="e.g. Cocktail"
                    required
                  />
                </div>
                <div className="form-group">
                  <label htmlFor="custom-drink-volume">Volume (ml)</label>
                  <input
                    id="custom-drink-volume"
                    type="number"
                    min="1"
                    max="5000"
                    value={customDrink.volume}
                    onChange={(e) => setCustomDrink({ ...customDrink, volume: Number(e.target.value) })}
                    required
                  />
                </div>
                <div className="form-group">
                  <label htmlFor="custom-drink-abv">ABV (%)</label>
                  <input
                    id="custom-drink-abv"
                    type="number"
                    step="0.1"
                    min="0"
                    max="100"
                    value={customDrink.abv}
                    onChange={(e) => setCustomDrink({ ...customDrink, abv: Number(e.target.value) })}
                    required
                  />
                </div>
                <div className="form-group">
                  <label htmlFor="custom-drink-calories">Calories (kcal)</label>
                  <input
                    id="custom-drink-calories"
                    type="number"
                    min="0"
                    max="5000"
                    value={customDrink.calories}
                    onChange={(e) => {
                      const val = e.target.value;
                      setCustomDrink({ ...customDrink, calories: val === '' ? '' : Number(val) });
                    }}
                    placeholder={`e.g. ${estimateCalories(customDrink.volume, customDrink.abv)} (estimated)`}
                  />
                </div>
                {!isEditing && (
                  <div className="form-group checkbox-group">
                    <label className="checkbox-label" htmlFor="save-preset-checkbox">
                      <input
                        id="save-preset-checkbox"
                        type="checkbox"
                        checked={saveAsPreset}
                        onChange={(e) => setSaveAsPreset(e.target.checked)}
                      />
                      Save as preset for future use
                    </label>
                  </div>
                )}
                <div className="form-actions">
                  <button type="button" onClick={() => (editDrink ? onClose() : setIsCustom(false))}>
                    {editDrink ? 'Cancel' : 'Back'}
                  </button>
                  <button type="submit" className="primary-btn">
                    {editDrink ? 'Save Changes' : 'Add Drink'}
                  </button>
                </div>
              </form>
            )}
          </>
        )}

        {!editDrink && <button type="button" className="close-btn" onClick={onClose}>Close</button>}
      </div>
    </div>
  );
}

export default DrinkLogger;
