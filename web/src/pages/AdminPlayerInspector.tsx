import { useEffect, useRef, useState } from 'react';
import { apiGet, apiPut } from '../lib/api';
import './admin-player-inspector.css';

type StatKey = 'strength' | 'intelligence' | 'luck' | 'endurance';
type StatValues = Record<StatKey, number>;
type AttributeValues = StatValues & { statPoints: number };
type Gear = {
  id: string; version: string; name: string; slot: string; rarity: string; quality: number;
  upgradeLevel: number; limitBreakPercent: number; baseStats: StatValues; effectiveStats: StatValues;
  isLocked: boolean; isEquipped: boolean; equippedSlot: string | null; blockedReason: string | null;
  isMarketListed?: boolean; specialAffixes?: unknown[];
};
type Snapshot = {
  player: { id: string; nickname: string; publicId: number; level: number };
  attributes: { version: string; values: AttributeValues; effective: StatValues; breakdown: unknown };
  gear: { items: Gear[]; slots: string[]; rarities: string[] };
};
const STATS: Array<[StatKey, string]> = [['strength', '力量'], ['intelligence', '智力'], ['luck', '运气'], ['endurance', '耐力']];
const RARITIES: Record<string, string> = { common: '普通', uncommon: '优秀', fine: '精良', rare: '稀有', epic: '史诗', legendary: '传说', mythic: '神话', exotic: '奇异', arcane: '奥术' };
const SLOTS: Record<string, string> = { head: '头部', chest: '上衣', legs: '腿部', boots: '鞋子', gloves: '手套', ring: '戒指', ring_1: '戒指一', ring_2: '戒指二', amulet: '护符', charm: '符咒', magic_stone: '魔法石' };
const SOURCES: Record<string, string> = { base: '基础属性', rod: '鱼竿', gear: '装备', medals: '奖牌与奖杯', guild: '公会', guildTrophies: '公会奖杯', artifacts: '神器固定加成', artifactPercentage: '神器额外加成', reincarnation: '转生', total: '最终属性' };
const display = (value: unknown) => typeof value === 'number' ? value.toLocaleString('zh-CN', { maximumFractionDigits: 3 }) : '—';
const validNumber = (value: unknown, max: number) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;
const message = (error: unknown) => error instanceof Error ? error.message : '操作失败，请稍后重试。';

function NumberField({ label, value, max, disabled, onChange }: { label: string; value: number; max: number; disabled?: boolean; onChange: (n: number) => void }) {
  return <label className="inspector-field"><span>{label}</span><input type="number" min="0" max={max} step="1" required disabled={disabled} value={Number.isFinite(value) ? value : ''} onChange={e => onChange(e.target.value === '' ? NaN : Number(e.target.value))} /></label>;
}

function Breakdown({ value }: { value: unknown }) {
  const rows: Array<{ name: string; values: any }> = Array.isArray(value)
    ? value.map((row: any) => ({ name: row.label || SOURCES[row.source || row.key] || row.source || row.key || '属性加成', values: row.values || row.stats || row }))
    : value && typeof value === 'object' ? Object.entries(value).filter(([key]) => key !== 'personalTrophyBonuses').map(([key, values]) => ({ name: SOURCES[key] || key, values })) : [];
  return <div className="admin-table-wrap"><table className="admin-table inspector-breakdown"><caption>属性组成</caption><thead><tr><th scope="col">来源</th>{STATS.map(([key, name]) => <th scope="col" key={key}>{name}</th>)}</tr></thead><tbody>{rows.map((row, i) => <tr key={i}><th scope="row">{row.name}</th>{STATS.map(([key]) => <td key={key}>{display(typeof row.values === 'number' ? row.values : row.values?.[key])}</td>)}</tr>)}</tbody></table></div>;
}

export default function AdminPlayerInspector({ p, onClose, onChanged, toast }: { p: { id: string }; onClose: () => void; onChanged: () => void; toast: (s: string) => void }) {
  const playerId = p.id;
  const dialog = useRef<HTMLDialogElement>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [tab, setTab] = useState<'attributes' | 'gear'>('attributes');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [values, setValues] = useState<AttributeValues | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [draft, setDraft] = useState<Gear | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [reason, setReason] = useState('');
  const generation = useRef(0);
  const dirty = !!snapshot && (tab === 'attributes' ? JSON.stringify(values) !== JSON.stringify(snapshot.attributes.values) : !!draft && JSON.stringify(draft) !== JSON.stringify(snapshot.gear.items.find(item => item.id === selectedId)));
  const close = () => { if (!saving && (!dirty || confirm('有尚未保存的修改，确认关闭？'))) onClose(); };
  const load = async (preferredId = selectedId) => {
    const requestId = ++generation.current;
    setLoading(true); setError('');
    try {
      const next = await apiGet<Snapshot>(`/api/admin/players/${playerId}/inspector`);
      if (requestId !== generation.current) return;
      setSnapshot(next); setValues({ ...next.attributes.values });
      const chosen = next.gear.items.find(item => item.id === preferredId) || next.gear.items[0] || null;
      setSelectedId(chosen?.id || ''); setDraft(chosen ? structuredClone(chosen) : null); setReason('');
      return true;
    } catch (e) { if (requestId === generation.current) { setError(message(e)); setSnapshot(null); setValues(null); setDraft(null); } return false; }
    finally { if (requestId === generation.current) setLoading(false); }
  };
  useEffect(() => { const previous = document.activeElement as HTMLElement | null; dialog.current?.showModal(); const original = document.body.style.overflow; document.body.style.overflow = 'hidden'; void load(''); return () => { generation.current++; document.body.style.overflow = original; previous?.focus(); }; }, [playerId]);
  const changeTab = (next: typeof tab) => { if (next === tab || saving) return; if (dirty && !confirm('切换会放弃尚未保存的修改，是否继续？')) return; if (snapshot) { setValues({ ...snapshot.attributes.values }); const original = snapshot.gear.items.find(item => item.id === selectedId); setDraft(original ? structuredClone(original) : null); } setReason(''); setError(''); setStatus(''); setTab(next); };
  const selectGear = (item: Gear) => { if (saving || item.id === selectedId) return; if (dirty && !confirm('切换装备会放弃尚未保存的修改，是否继续？')) return; setSelectedId(item.id); setDraft(structuredClone(item)); setReason(''); setError(''); setStatus(''); };
  const refresh = () => { if (!saving && (!dirty || confirm('重新读取会放弃尚未保存的修改，是否继续？'))) { setStatus(''); void load(); } };
  const save = async () => {
    if (!snapshot || saving || loading || !dirty) return;
    if (!reason.trim() || reason.trim().length > 120) { setError('请填写 1 至 120 字的修改原因。'); return; }
    if (tab === 'attributes' && (!values || !Object.values(values).every(n => validNumber(n, 1_000_000_000)))) { setError('属性和剩余属性点必须为 0 至 1,000,000,000 的整数。'); return; }
    if (tab === 'gear' && (!draft || !draft.name.trim() || draft.name.length > 64 || !validNumber(draft.quality, 100) || !validNumber(draft.upgradeLevel, 10) || !validNumber(draft.limitBreakPercent, 20) || !STATS.every(([key]) => validNumber(draft.baseStats[key], 1_000_000_000)))) { setError('请检查装备名称及数值范围，所有属性必须为非负整数。'); return; }
    if (!confirm(`确认保存 ${snapshot.player.nickname} 的${tab === 'attributes' ? '基础属性和剩余属性点' : `装备「${draft?.name}」`}？\n修改原因：${reason.trim()}`)) return;
    setSaving(true); setError(''); setStatus('');
    try {
      if (tab === 'attributes') await apiPut(`/api/admin/players/${playerId}/attributes`, { version: snapshot.attributes.version, values, reason: reason.trim() });
      else if (draft) {
        const original = snapshot.gear.items.find(item => item.id === draft.id)!;
        const changes: Record<string, unknown> = {};
        for (const key of ['name', 'rarity', 'quality', 'upgradeLevel', 'limitBreakPercent', 'baseStats', 'isLocked', 'isEquipped', 'equippedSlot'] as const) if (JSON.stringify(draft[key]) !== JSON.stringify(original[key])) changes[key] = draft[key];
        await apiPut(`/api/admin/players/${playerId}/gear/${draft.id}`, { version: original.version, changes, reason: reason.trim() });
      }
      toast('玩家修改已保存'); onChanged();
      const refreshed = await load();
      setStatus(refreshed ? '保存成功，已重新读取最新属性与装备。' : '保存成功，但最新详情读取失败。请重新读取后继续修改。');
    } catch (e) { setError(`${message(e)} 如数据已发生变化，请点击「重新读取」后再修改。`); }
    finally { setSaving(false); }
  };
  const items = (snapshot?.gear.items || []).filter(item => (!query.trim() || `${item.name} ${item.id} ${SLOTS[item.slot] || item.slot}`.toLowerCase().includes(query.trim().toLowerCase())) && (filter === 'all' || filter === 'equipped' && item.isEquipped || filter === 'bag' && !item.isEquipped || filter === 'blocked' && !!item.blockedReason));
  const blocked = !!draft?.blockedReason;
  const magicStone = draft?.slot === 'magic_stone';
  const availableSlots = (snapshot?.gear.slots || []).filter(slot => draft?.slot === 'ring' ? slot === 'ring_1' || slot === 'ring_2' : slot === draft?.slot);
  return <dialog className="admin-inspector" ref={dialog} aria-labelledby="inspector-title" onCancel={e => { e.preventDefault(); close(); }}>
    <div className="admin-page inspector-shell">
      <header className="inspector-header"><div><p className="inspector-eyebrow">玩家详情</p><h2 id="inspector-title">{snapshot ? <>{snapshot.player.nickname} <span className="muted">#{snapshot.player.publicId}</span></> : '装备 / 属性'}</h2><p className="muted">查看属性来源与装备明细，修改后即时重新计算。</p></div><button type="button" className="secondary-button" disabled={saving} onClick={close} aria-label="关闭玩家详情">关闭</button></header>
      <div className="inspector-navigation"><div className="segmented-control" aria-label="玩家详情分类"><button type="button" aria-pressed={tab === 'attributes'} onClick={() => changeTab('attributes')}>属性</button><button type="button" aria-pressed={tab === 'gear'} onClick={() => changeTab('gear')}>装备{snapshot ? ` (${snapshot.gear.items.length})` : ''}</button></div><button className="secondary-button" type="button" onClick={refresh} disabled={loading || saving}>重新读取</button></div>
      {error && <p className="inspector-message inspector-error" role="alert">{error}</p>}{status && <p className="inspector-message inspector-success" role="status">{status}</p>}
      <div className="inspector-content" aria-busy={loading || saving}>
        {loading ? <p className="inspector-empty" role="status">正在读取玩家详情…</p> : !snapshot ? <p className="inspector-empty">读取失败，请点击「重新读取」。</p> : tab === 'attributes' ? <>
          <section aria-labelledby="effective-heading"><h3 id="effective-heading">当前生效属性</h3><div className="inspector-stat-grid">{STATS.map(([key, label]) => <div className="admin-stat" key={key}><span>{label}</span><b>{display(snapshot.attributes.effective[key])}</b></div>)}</div><p className="muted inspector-help">最终属性包含装备、鱼竿、天赋及增益等效果；百分比加成和取整会影响合计。</p><Breakdown value={snapshot.attributes.breakdown} /></section>
          <section className="inspector-edit-section" aria-labelledby="attributes-heading"><h3 id="attributes-heading">修改基础属性</h3><p className="muted inspector-help">这里设置基础值；装备等加成由游戏自动计算。剩余属性点为修改后的绝对值。</p><fieldset disabled={saving}><legend className="inspector-sr-only">基础属性与剩余属性点</legend><div className="inspector-field-grid">{STATS.map(([key, label]) => <NumberField key={key} label={`基础${label}`} value={values?.[key] ?? 0} max={1_000_000_000} onChange={n => setValues(v => v ? { ...v, [key]: n } : v)} />)}<NumberField label="剩余属性点" value={values?.statPoints ?? 0} max={1_000_000_000} onChange={n => setValues(v => v ? { ...v, statPoints: n } : v)} /></div></fieldset></section>
        </> : <div className="inspector-gear-layout"><section className="inspector-gear-list" aria-label="装备列表"><label className="inspector-field"><span>搜索装备</span><input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="名称、部位或装备 ID" /></label><label className="inspector-field"><span>装备状态</span><select value={filter} onChange={e => setFilter(e.target.value)}><option value="all">全部装备</option><option value="equipped">已穿戴</option><option value="bag">背包中</option><option value="blocked">交易锁定中</option></select></label><p className="muted inspector-help">共 {items.length} 件，点击查看与修改</p><div className="inspector-gear-items">{items.length ? items.map(item => <button type="button" className="inspector-gear-item" key={item.id} disabled={saving} aria-pressed={item.id === selectedId} onClick={() => selectGear(item)}><span><b>{item.name}</b><strong>+{item.upgradeLevel}</strong></span><small>{RARITIES[item.rarity] || item.rarity} · {SLOTS[item.slot] || item.slot} · 品质 {item.quality}</small><small>{item.isEquipped ? '已穿戴' : '背包中'}{item.isLocked ? ' · 已锁定' : ''}{item.blockedReason ? ' · 交易锁定' : ''}</small></button>) : <p className="inspector-empty">没有符合条件的装备。</p>}</div></section><section className="inspector-gear-editor" aria-labelledby="gear-heading">{draft ? <><h3 id="gear-heading">{draft.name}</h3><p className="muted inspector-id">装备 ID：{draft.id}</p>{blocked && <p className="inspector-message inspector-error" role="status">{draft.blockedReason}</p>}<div className="inspector-stat-grid">{STATS.map(([key, label]) => <div className="admin-stat" key={key}><span>生效{label}</span><b>{display(draft.effectiveStats[key])}</b></div>)}</div><p className="muted inspector-help">生效属性为当前保存值，修改后的结果将在保存后刷新。</p><fieldset disabled={saving || blocked}><legend className="inspector-sr-only">装备修改</legend><div className="inspector-field-grid"><label className="inspector-field inspector-wide"><span>装备名称</span><input maxLength={64} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label><label className="inspector-field"><span>稀有度</span><select value={draft.rarity} onChange={e => setDraft({ ...draft, rarity: e.target.value })}>{snapshot.gear.rarities.map(rarity => <option key={rarity} value={rarity}>{RARITIES[rarity] || rarity}</option>)}</select></label><NumberField label="品质 (0–100)" value={draft.quality} max={100} onChange={n => setDraft({ ...draft, quality: n })} /><NumberField label="强化等级 (0–10)" value={draft.upgradeLevel} max={10} onChange={n => setDraft({ ...draft, upgradeLevel: n })} /><NumberField label="破限百分比 (0–20)" value={draft.limitBreakPercent} max={20} onChange={n => setDraft({ ...draft, limitBreakPercent: n })} />{STATS.map(([key, label]) => <NumberField key={key} label={`装备基础${label}`} value={draft.baseStats?.[key] ?? 0} max={1_000_000_000} onChange={n => setDraft({ ...draft, baseStats: { ...draft.baseStats, [key]: n } })} />)}<label className="inspector-checkbox"><input type="checkbox" checked={draft.isLocked} onChange={e => setDraft({ ...draft, isLocked: e.target.checked })} />锁定装备</label><label className="inspector-checkbox"><input type="checkbox" checked={draft.isEquipped} disabled={magicStone} onChange={e => setDraft({ ...draft, isEquipped: e.target.checked, equippedSlot: e.target.checked ? availableSlots[0] || draft.slot : null })} />穿戴装备</label>{draft.isEquipped && <label className="inspector-field"><span>穿戴位置</span><select disabled={magicStone} value={draft.equippedSlot || ''} onChange={e => setDraft({ ...draft, equippedSlot: e.target.value })}>{availableSlots.map(slot => <option key={slot} value={slot}>{SLOTS[slot] || slot}</option>)}</select></label>}</div></fieldset><p className="muted inspector-help">破限仅适用于奇异、奥术装备与神话魔法石。魔法石保持专属槽位。目标槽位已有装备时，请先卸下原装备。</p>{!!draft.specialAffixes?.length && <details className="inspector-affixes"><summary>查看特殊词条</summary><pre>{JSON.stringify(draft.specialAffixes, null, 2)}</pre></details>}</> : <p className="inspector-empty">该玩家暂无装备。</p>}</section></div>}
      </div>
      {snapshot && !loading && <footer className="inspector-footer"><label className="inspector-field"><span>修改原因</span><input value={reason} maxLength={120} disabled={saving} placeholder="必填，将记录在管理审计中" onChange={e => setReason(e.target.value)} /></label><div className="inspector-save-actions"><span className="muted" role="status">{dirty ? '有未保存的修改' : '当前内容已同步'}</span><button className="primary-button" type="button" disabled={saving || !dirty || tab === 'gear' && (blocked || !draft)} onClick={() => void save()}>{saving ? '正在保存…' : tab === 'attributes' ? '保存属性' : '保存装备'}</button></div></footer>}
    </div>
  </dialog>;
}

