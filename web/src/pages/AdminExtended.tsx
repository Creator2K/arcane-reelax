import { useEffect, useState } from 'react';
import { api, apiGet, apiPost, apiPut } from '../lib/api';
import { fmt, RARITIES, rarityStyle } from '../lib/ui';

type Toast = (message: string) => void;

function RmtAsset({ item }: { item: any }) {
  const rarity = RARITIES.find((value) => value.id === item.assetRarity);
  const isGear = item.assetType === 'gear';
  const upgrade = Number(item.assetUpgradeLevel);
  const name = String(item.assetName || '交易物品');
  const displayName = isGear && Number.isInteger(upgrade) && upgrade > 0 && !/\+\s*\d+\s*$/.test(name) ? `${name} +${upgrade}` : name;
  const quality = item.assetQuality;
  const style = rarity ? rarityStyle(rarity.id) : undefined;
  return (
    <span className="rmt-asset">
      <span className="rmt-asset-name rmt-asset-tone" data-gradient={!!rarity && rarity.colors.length > 1} style={style}>{displayName}</span>
      {(rarity || isGear) && <span className="rmt-asset-rarity rmt-asset-tone" data-gradient={!!rarity && rarity.colors.length > 1} style={style}>{rarity?.name || '稀有度未知'}</span>}
      {isGear && typeof quality === 'number' && Number.isFinite(quality) && <span className="rmt-asset-detail">品质 {quality.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}%</span>}
      {isGear && item.assetUnavailable && <span className="rmt-asset-detail">已回收 / 销毁</span>}
      {isGear && item.assetHistoryEstimated && <span className="rmt-asset-detail">历史资料恢复，待核实</span>}
    </span>
  );
}

function useLoad<T>(path: string) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const load = async () => {
    setLoading(true);
    try { setData(await apiGet<T>(path)); setError(''); }
    catch (e: any) { setError(e.message); }
    finally { setLoading(false); }
  };
  useEffect(() => { void load(); }, [path]);
  return { data, error, loading, reload: load };
}

export function AdminContentTab({ toast }: { toast: Toast }) {
  const [kind, setKind] = useState<'fish' | 'biome'>('fish');
  const [query, setQuery] = useState('');
  const [fish, setFish] = useState<any[]>([]);
  const [biomes, setBiomes] = useState<any[]>([]);
  const [overview, setOverview] = useState<any>(null);
  const [editing, setEditing] = useState<any>(null);
  const [error, setError] = useState('');
  const emptyFish = { id: '', name: '', description: '', biomeId: 'b_001', rarity: 'common', sellPrice: 25, imagePath: '' };
  const emptyBiome = { id: 'b_018', name: '', theme: '', requiredLevel: 1, unlockCost: 0, valueMultiplier: 1.1, directGoldMin: 50, directGoldMax: 100, orderIndex: 18 };
  const [form, setForm] = useState<any>(emptyFish);

  const load = async () => {
    try {
      const [f, b, o] = await Promise.all([
        apiGet<any>(`/api/admin/content/fish?q=${encodeURIComponent(query)}&limit=200`),
        apiGet<any>('/api/admin/content/biomes'),
        apiGet<any>('/api/admin/content/overview'),
      ]);
      setFish(f.items ?? []); setBiomes(b.items ?? []); setOverview(o); setError('');
    } catch (e: any) { setError(e.message); }
  };
  useEffect(() => { void load(); }, []);
  useEffect(() => { const t = setTimeout(load, 300); return () => clearTimeout(t); }, [query]);

  const switchKind = (next: 'fish' | 'biome') => {
    setKind(next); setEditing(null); setForm(next === 'fish' ? emptyFish : emptyBiome);
  };

  const save = async () => {
    try {
      if (kind === 'fish') {
        const path = editing ? `/api/admin/content/fish/${editing.id}` : '/api/admin/content/fish';
        if (editing) await apiPut(path, form);
        else await apiPost(path, form);
        toast(editing ? '鱼种已更新' : '鱼种已创建');
      } else {
        const path = editing ? `/api/admin/content/biomes/${editing.id}` : '/api/admin/content/biomes';
        if (editing) await apiPut(path, form);
        else await apiPost(path, form);
        toast(editing ? '地图已更新' : '地图已创建');
      }
      setEditing(null); setForm(kind === 'fish' ? emptyFish : emptyBiome); await load();
    } catch (e: any) { setError(e.message); }
  };

  const editFish = (row: any) => { setEditing(row); setForm({ ...row }); setKind('fish'); };
  const editBiome = (row: any) => { setEditing(row); setForm({ ...row }); setKind('biome'); };
  const removeFish = async (row: any) => {
    if (!window.confirm(`删除鱼种「${row.name}」？此操作不可撤销。`)) return;
    try { await api(`/api/admin/content/fish/${row.id}`, { method: 'DELETE' }); toast('已删除'); await load(); }
    catch (e: any) { setError(e.message); }
  };

  return (
    <div className="admin-panels">
      {overview && (
        <div className="admin-grid">
          <div className="admin-stat"><span>鱼种</span><b className="mono">{fmt(overview.counts.fish)}</b></div>
          <div className="admin-stat"><span>地图</span><b className="mono">{fmt(overview.counts.biomes)}</b></div>
          <div className="admin-stat"><span>鱼竿</span><b className="mono">{fmt(overview.counts.rods)}</b></div>
          <div className="admin-stat"><span>成就</span><b className="mono">{fmt(overview.counts.achievements)}</b></div>
          <div className="admin-stat"><span>任务模板</span><b className="mono">{fmt(overview.counts.questTemplates)}</b></div>
        </div>
      )}
      <section className="admin-panel">
        <div className="admin-editor-head">
          <div className="segmented-control">
            <button type="button" aria-pressed={kind === 'fish'} onClick={() => switchKind('fish')}>鱼种</button>
            <button type="button" aria-pressed={kind === 'biome'} onClick={() => switchKind('biome')}>地图</button>
          </div>
          {kind === 'fish' && <input placeholder="搜索鱼种 ID / 名称" value={query} onChange={(e) => setQuery(e.target.value)} />}
        </div>
        {error && <div className="operation-error">{error}</div>}
        <div className="admin-editor-grid">
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>{kind === 'fish' ? <tr><th>ID</th><th>鱼种</th><th>地图</th><th>稀有度</th><th>价格</th><th>操作</th></tr> : <tr><th>ID</th><th>地图</th><th>等级</th><th>解锁价</th><th>鱼种数</th><th>操作</th></tr>}</thead>
              <tbody>
                {kind === 'fish' ? fish.map((row) => (
                  <tr key={row.id}>
                    <td className="mono">{row.id}</td><td>{row.name}</td><td>{row.biomeId}</td><td>{row.rarity}</td><td className="gold-text mono">{fmt(row.sellPrice)}</td>
                    <td className="admin-row-actions"><button className="secondary-button" onClick={() => editFish(row)}>编辑</button><button className="danger-button" onClick={() => removeFish(row)}>删除</button></td>
                  </tr>
                )) : biomes.map((row) => (
                  <tr key={row.id}>
                    <td className="mono">{row.id}</td><td>{row.name}</td><td>{row.requiredLevel}</td><td className="gold-text mono">{fmt(row.unlockCost)}</td><td>{row.fishCount}</td>
                    <td><button className="secondary-button" onClick={() => editBiome(row)}>编辑</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <aside className="admin-form-card">
            <h3>{editing ? `编辑${kind === 'fish' ? '鱼种' : '地图'}` : `新增${kind === 'fish' ? '鱼种' : '地图'}`}</h3>
            {kind === 'fish' ? (
              <>
                <label>ID<input value={form.id} disabled={!!editing} onChange={(e) => setForm({ ...form, id: e.target.value })} /></label>
                <label>名称<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
                <div className="admin-form-pair">
                  <label>地图<select value={form.biomeId} onChange={(e) => setForm({ ...form, biomeId: e.target.value })}>{biomes.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></label>
                  <label>稀有度<select value={form.rarity} onChange={(e) => setForm({ ...form, rarity: e.target.value })}>{['common','uncommon','fine','rare','epic','legendary','mythic','exotic','arcane'].map((r) => <option key={r}>{r}</option>)}</select></label>
                </div>
                <label>售价<input type="number" value={form.sellPrice} onChange={(e) => setForm({ ...form, sellPrice: Number(e.target.value) })} /></label>
                <label>图片路径<input value={form.imagePath} onChange={(e) => setForm({ ...form, imagePath: e.target.value })} /></label>
                <label>描述<textarea value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
              </>
            ) : (
              <>
                <label>ID<input value={form.id} disabled={!!editing} onChange={(e) => setForm({ ...form, id: e.target.value })} /></label>
                <label>名称<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
                <div className="admin-form-pair">
                  <label>等级<input type="number" value={form.requiredLevel} onChange={(e) => setForm({ ...form, requiredLevel: Number(e.target.value) })} /></label>
                  <label>解锁金币<input type="number" value={form.unlockCost} onChange={(e) => setForm({ ...form, unlockCost: Number(e.target.value) })} /></label>
                </div>
                <label>价值倍率<input type="number" step="0.01" value={form.valueMultiplier} onChange={(e) => setForm({ ...form, valueMultiplier: Number(e.target.value) })} /></label>
                <label>主题描述<textarea value={form.theme} onChange={(e) => setForm({ ...form, theme: e.target.value })} /></label>
              </>
            )}
            <div className="admin-form-actions">
              <button className="primary-button" type="button" onClick={save}>{editing ? '保存修改' : '创建'}</button>
              <button className="ghost-button" type="button" onClick={() => { setEditing(null); setForm(kind === 'fish' ? emptyFish : emptyBiome); }}>清空</button>
            </div>
          </aside>
        </div>
      </section>
    </div>
  );
}

export function AdminAnnouncementsTab({ toast }: { toast: Toast }) {
  const { data, error, reload } = useLoad<any>('/api/admin/announcements');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [level, setLevel] = useState('info');
  const create = async () => {
    await apiPost('/api/admin/announcements', { title, body, level });
    setTitle(''); setBody(''); toast('公告已发布'); await reload();
  };
  const toggle = async (item: any) => { await apiPut(`/api/admin/announcements/${item.id}`, { isActive: !item.isActive }); await reload(); };
  const remove = async (item: any) => { if (!window.confirm(`删除公告「${item.title}」？`)) return; await api(`/api/admin/announcements/${item.id}`, { method: 'DELETE' }); toast('公告已删除'); await reload(); };
  return (
    <div className="admin-panels">
      <section className="admin-panel">
        <h3>发布全服公告</h3>
        <div className="admin-form-card admin-form-inline">
          <label>标题<input value={title} onChange={(e) => setTitle(e.target.value)} /></label>
          <label>正文<textarea value={body} onChange={(e) => setBody(e.target.value)} /></label>
          <label>级别<select value={level} onChange={(e) => setLevel(e.target.value)}><option value="info">信息</option><option value="success">成功</option><option value="warning">警告</option><option value="danger">紧急</option></select></label>
          <button className="primary-button" disabled={!title || !body} onClick={create}>发布</button>
        </div>
      </section>
      {error && <div className="operation-error">{error}</div>}
      <section className="admin-panel">
        <h3>公告列表</h3>
        <div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>标题</th><th>正文</th><th>级别</th><th>状态</th><th>时间</th><th>操作</th></tr></thead><tbody>
          {data?.items?.map((item: any) => <tr key={item.id}><td>{item.title}</td><td className="admin-long-cell">{item.body}</td><td>{item.level}</td><td>{item.isActive ? '展示中' : '已下线'}</td><td className="mono">{new Date(item.createdAt).toLocaleString('zh-CN')}</td><td className="admin-row-actions"><button className="secondary-button" onClick={() => toggle(item)}>{item.isActive ? '下线' : '上线'}</button><button className="danger-button" onClick={() => remove(item)}>删除</button></td></tr>)}
        </tbody></table></div>
      </section>
    </div>
  );
}

const SETTINGS_DEFAULTS = {
  'site.branding': {
    appName: '奥术摸鱼大师',
    qqGroupNumber: '1087387691',
    qqGroupUrl: 'https://qm.qq.com/q/k83DCm1Zfi',
    supportEmail: '',
    icpRecord: '粤ICP备2026111521号',
    policeRecord: '粤公网安备44040202001962号',
  },
  'security.registration': {
    allowRegistration: true,
    requireEmailVerification: false,
    requireAgreement: true,
  },
};

export function AdminSettingsTab({ toast }: { toast: Toast }) {
  const { data, error, reload } = useLoad<any>('/api/admin/settings');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [branding, setBranding] = useState<any>(SETTINGS_DEFAULTS['site.branding']);
  const [registration, setRegistration] = useState<any>(SETTINGS_DEFAULTS['security.registration']);
  const [qqEnabled, setQqEnabled] = useState(true);
  const [qqText, setQqText] = useState('');
  const [qqCount, setQqCount] = useState(0);
  const [qqUpdatedAt, setQqUpdatedAt] = useState<string | null>(null);
  const [qqSaving, setQqSaving] = useState(false);
  const loadQq = async () => {
    try {
      const r = await api<any>('/api/admin/qq-whitelist');
      setQqEnabled(Boolean(r.enabled));
      setQqText(Array.isArray(r.qqNumbers) ? r.qqNumbers.join('\n') : '');
      setQqCount(Number(r.count ?? 0));
      setQqUpdatedAt(r.updatedAt ?? null);
    } catch { /* ignore */ }
  };
  useEffect(() => { loadQq(); }, []);
  const saveQq = async (mode: 'replace' | 'append' | 'remove', overrideText?: string, overrideEnabled?: boolean) => {
    setQqSaving(true);
    try {
      const r = await apiPut<any>('/api/admin/qq-whitelist', {
        enabled: overrideEnabled ?? qqEnabled,
        rawText: overrideText ?? qqText,
        mode,
      });
      setQqEnabled(Boolean(r.enabled));
      setQqText(Array.isArray(r.qqNumbers) ? r.qqNumbers.join('\n') : '');
      setQqCount(Number(r.count ?? 0));
      setQqUpdatedAt(r.updatedAt ?? null);
      toast(`QQ 白名单已更新，当前共 ${r.count} 个 QQ 号`);
    } catch (e: any) { toast(`保存失败：${e.message}`); }
    finally { setQqSaving(false); }
  };
  const onQqFileUpload = (file: File | null) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const content = String(reader.result ?? '');
      setQqText(content);
      toast(`已读取文件「${file.name}」，请点击「覆盖保存」或「追加导入」生效`);
    };
    reader.readAsText(file, 'utf-8');
  };
  useEffect(() => {
    if (!data?.items) return;
    setDrafts(Object.fromEntries(data.items.map((item: any) => [item.key, JSON.stringify(item.value)])));
    const map = new Map(data.items.map((item: any) => [item.key, item.value]));
    setBranding({ ...SETTINGS_DEFAULTS['site.branding'], ...(map.get('site.branding') as object || {}) });
    setRegistration({ ...SETTINGS_DEFAULTS['security.registration'], ...(map.get('security.registration') as object || {}) });
  }, [data]);
  const save = async (key: string, value?: unknown) => {
    try {
      await apiPut(`/api/admin/settings/${encodeURIComponent(key)}`, { value: value ?? JSON.parse(drafts[key]) });
      toast(`${key} 已保存`);
      await reload();
    } catch (e: any) { toast(e.message); }
  };
  const saveStructured = async (key: keyof typeof SETTINGS_DEFAULTS, value: any) => {
    await save(key, value);
  };
  const knownKeys = new Set([...Object.keys(SETTINGS_DEFAULTS), 'security.qqWhitelist', 'mail.smtp', 'bot.config']);
  return (
    <div className="admin-panels">
      {error && <div className="operation-error">{error}</div>}
      <section className="admin-panel">
        <h3>站点配置</h3>
        <p className="muted">设置站点基础名称。</p>
        <div className="admin-form-card" style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(240px, 1fr))', gap: 12 }}>
          <label>游戏名称<input value={branding.appName ?? ''} onChange={(e) => setBranding({ ...branding, appName: e.target.value })} /></label>
        </div>
        <div className="admin-toolbar"><button className="primary-button" type="button" onClick={() => saveStructured('site.branding', { appName: branding.appName ?? '' })}>保存站点配置</button></div>
      </section>

      <section className="admin-panel">
        <h3>QQ 白名单验证（注册与交易）</h3>
        <p className="muted">启用后，仅白名单内的 QQ 号对应的 QQ 邮箱（<code>QQ号@qq.com</code>）可以通过注册和交易验证，无需邮件验证码。当前已收录 <b>{qqCount}</b> 个 QQ 号{qqUpdatedAt ? `（更新于 ${new Date(qqUpdatedAt).toLocaleString('zh-CN')}）` : ''}。</p>
        <div className="admin-form-card" style={{ display: 'grid', gap: 12 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              启用 QQ 白名单验证
              <select value={qqEnabled ? 'true' : 'false'} onChange={(e) => { const next = e.target.value === 'true'; setQqEnabled(next); saveQq('replace', undefined, next); }}>
                <option value="true">已启用（仅白名单 QQ 邮箱可注册与交易）</option>
                <option value="false">已关闭</option>
              </select>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              上传 QQ 列表文件（.txt / .csv）
              <input type="file" accept=".txt,.csv,.text" onChange={(e) => onQqFileUpload(e.target.files?.[0] ?? null)} />
            </label>
          </div>
          <label>
            QQ 号列表（支持换行、逗号、空格分隔，也兼容直接粘贴 <code>123456@qq.com</code>）
            <textarea
              rows={8}
              style={{ width: '100%', fontFamily: 'monospace', marginTop: 6 }}
              placeholder={'12345678\n87654321\n10001@qq.com'}
              value={qqText}
              onChange={(e) => setQqText(e.target.value)}
            />
          </label>
          <div className="admin-toolbar">
            <button className="primary-button" type="button" disabled={qqSaving} onClick={() => saveQq('replace')}>{qqSaving ? '保存中…' : '覆盖保存白名单'}</button>
            <button className="secondary-button" type="button" disabled={qqSaving} onClick={() => saveQq('append')}>追加导入</button>
            <button className="danger-button" type="button" disabled={qqSaving} onClick={() => { if (window.confirm('确认清空全部 QQ 白名单？')) saveQq('replace', ''); }}>清空列表</button>
          </div>
        </div>
      </section>

      <section className="admin-panel">
        <h3>注册与验证</h3>
        <div className="admin-form-card" style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(240px, 1fr))', gap: 12 }}>
          <label>允许新账号注册<select value={registration.allowRegistration ? 'true' : 'false'} onChange={(e) => setRegistration({ ...registration, allowRegistration: e.target.value === 'true' })}><option value="true">允许</option><option value="false">暂停注册</option></select></label>
          <label>注册必须邮箱验证<select value={registration.requireEmailVerification ? 'true' : 'false'} onChange={(e) => setRegistration({ ...registration, requireEmailVerification: e.target.value === 'true' })}><option value="true">必须验证</option><option value="false">可跳过</option></select></label>
          <label>必须同意用户协议<select value={registration.requireAgreement ? 'true' : 'false'} onChange={(e) => setRegistration({ ...registration, requireAgreement: e.target.value === 'true' })}><option value="true">必须同意</option><option value="false">可跳过</option></select></label>
        </div>
        <div className="admin-toolbar"><button className="primary-button" type="button" onClick={() => saveStructured('security.registration', registration)}>保存注册策略</button></div>
      </section>

      <section className="admin-panel">
        <h3>其他运行参数</h3>
        <div className="admin-settings-list">
          {data?.items?.filter((item: any) => !knownKeys.has(item.key)).map((item: any) => <div className="admin-setting-row" key={item.key}><div><b className="mono">{item.key}</b><small>值支持 JSON；对象和数组会原样保存。</small></div><input value={drafts[item.key] ?? ''} onChange={(e) => setDrafts({ ...drafts, [item.key]: e.target.value })} /><button className="primary-button" onClick={() => save(item.key)}>保存</button></div>)}
        </div>
      </section>
    </div>
  );
}

export function AdminMarketTab({ toast }: { toast: Toast }) {
  const { data, error, reload } = useLoad<any>('/api/admin/market/orders');
  const cancel = async (id: string) => { if (!window.confirm('撤销这笔市场订单？')) return; await apiPost(`/api/admin/market/orders/${id}/cancel`, {}); toast('订单已撤销'); await reload(); };
  return (
    <section className="admin-panel">
      <h3>市场订单</h3>
      {error && <div className="operation-error">{error}</div>}
      <div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>玩家</th><th>资产</th><th>方向</th><th>价格</th><th>剩余</th><th>状态</th><th>创建时间</th><th>操作</th></tr></thead><tbody>
        {data?.items?.map((o: any) => <tr key={o.id}><td>{o.owner?.nickname ?? o.ownerId}</td><td>{o.fishId ?? o.gearId ?? o.itemType ?? o.assetType}</td><td>{o.side}</td><td className="gold-text mono">{fmt(o.limitUnitPrice)}</td><td>{fmt(o.remainingQuantity)}</td><td>{o.status}</td><td className="mono">{new Date(o.createdAt).toLocaleString('zh-CN')}</td><td>{o.status === 'active' && <button className="danger-button" onClick={() => cancel(o.id)}>撤销</button>}</td></tr>)}
      </tbody></table></div>
    </section>
  );
}

export function AdminSocialTab() {
  const { data, error } = useLoad<any>('/api/admin/social/overview');
  return (
    <div className="admin-panels">
      {error && <div className="operation-error">{error}</div>}
      <section className="admin-panel"><h3>公会</h3><div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>公会</th><th>简称</th><th>等级</th><th>成员</th><th>资金</th><th>税率</th></tr></thead><tbody>
        {data?.guilds?.map((g: any) => <tr key={g.id}><td>{g.name}</td><td>[{g.tag}]</td><td>{g.level}</td><td>{g.memberCount}</td><td className="gold-text mono">{fmt(g.treasuryGold)}</td><td>{g.taxRatePercent}%</td></tr>)}
      </tbody></table></div></section>
      <section className="admin-panel"><h3>组队船</h3><div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>船只</th><th>地图</th><th>状态</th><th>公开性</th><th>资金</th><th>创建时间</th></tr></thead><tbody>
        {data?.boats?.map((b: any) => <tr key={b.id}><td>{b.name}</td><td>{b.biomeId}</td><td>{b.status}</td><td>{b.visibility}</td><td className="gold-text mono">{fmt(b.treasuryGold)}</td><td className="mono">{new Date(b.createdAt).toLocaleString('zh-CN')}</td></tr>)}
      </tbody></table></div></section>
    </div>
  );
}

export function AdminAuditTab() {
  const { data, error } = useLoad<any>('/api/admin/audit?limit=300');
  return (
    <section className="admin-panel">
      <h3>操作审计</h3>
      {error && <div className="operation-error">{error}</div>}
      <div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>时间</th><th>管理员</th><th>动作</th><th>对象</th><th>详情</th></tr></thead><tbody>
        {data?.items?.map((row: any) => <tr key={row.id}><td className="mono">{new Date(row.createdAt).toLocaleString('zh-CN')}</td><td>{row.actor}</td><td className="mono">{row.action}</td><td className="mono">{row.targetType}{row.targetId ? `:${row.targetId}` : ''}</td><td className="admin-long-cell">{JSON.stringify(row.details)}</td></tr>)}
      </tbody></table></div>
    </section>
  );
}

export function AdminBotsTab({ toast }: { toast: Toast }) {
  const [subTab, setSubTab] = useState<'guilds' | 'players'>('guilds');
  const [overview, setOverview] = useState<any>(null);
  const [playersData, setPlayersData] = useState<any>({ items: [], total: 0, page: 1, limit: 30 });
  const [query, setQuery] = useState('');
  const [guildFilter, setGuildFilter] = useState('');
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState(false);

  const loadOverview = async () => {
    try { setOverview(await apiGet<any>('/api/admin/bots/overview')); }
    catch (e: any) { toast(`读取人机总览失败：${e.message}`); }
  };

  const loadPlayers = async (nextPage = page, nextQ = query, nextGuild = guildFilter) => {
    try {
      const qs = new URLSearchParams({ page: String(nextPage), limit: '30' });
      if (nextQ.trim()) qs.set('q', nextQ.trim());
      if (nextGuild) qs.set('guildId', nextGuild);
      setPlayersData(await apiGet<any>(`/api/admin/bots/players?${qs.toString()}`));
    } catch (e: any) { toast(`读取人机玩家失败：${e.message}`); }
  };

  useEffect(() => { void loadOverview(); void loadPlayers(1, '', ''); }, []);

  const toggleRunning = async () => {
    if (!overview) return;
    setBusy(true);
    try {
      const next = !overview.status.enabled;
      await apiPost('/api/admin/bots/toggle', { enabled: next });
      toast(next ? '人机模拟已恢复运行' : '人机模拟已暂停');
      await loadOverview();
    } catch (e: any) { toast(`操作失败：${e.message}`); }
    finally { setBusy(false); }
  };

  const syncNow = async () => {
    setBusy(true);
    try {
      await apiPost('/api/admin/bots/sync-now', {});
      toast('已完成一次人机成长同步与钓鱼结算');
      await Promise.all([loadOverview(), loadPlayers(page, query, guildFilter)]);
    } catch (e: any) { toast(`同步失败：${e.message}`); }
    finally { setBusy(false); }
  };

  const editGuild = async (g: any) => {
    const name = window.prompt('人机公会名称', g.name);
    if (name === null) return;
    const tag = window.prompt('公会简称（1-8字）', g.tag);
    if (tag === null) return;
    const lvRaw = window.prompt('公会等级', String(g.level));
    if (lvRaw === null) return;
    const level = Number(lvRaw);
    if (!Number.isInteger(level) || level < 1) { toast('等级必须是正整数'); return; }
    try {
      await apiPut(`/api/admin/bots/guilds/${g.id}`, { name: name.trim(), tag: tag.trim(), level });
      toast('人机公会已更新');
      await loadOverview();
    } catch (e: any) { toast(`更新失败：${e.message}`); }
  };

  const editBotPlayer = async (p: any) => {
    const nickname = window.prompt('人机昵称', p.nickname);
    if (nickname === null) return;
    const lvRaw = window.prompt('人机等级', String(p.level));
    if (lvRaw === null) return;
    const level = Number(lvRaw);
    if (!Number.isInteger(level) || level < 1) { toast('等级必须是正整数'); return; }
    try {
      await apiPut(`/api/admin/bots/players/${p.id}`, { nickname: nickname.trim(), level });
      toast('人机玩家已更新');
      await loadPlayers(page, query, guildFilter);
    } catch (e: any) { toast(`更新失败：${e.message}`); }
  };

  const removeBotPlayer = async (p: any) => {
    if (!window.confirm(`确认删除人机玩家「${p.nickname}」(#${p.publicId})？`)) return;
    try {
      await api(`/api/admin/bots/players/${p.id}`, { method: 'DELETE' });
      toast('已删除人机玩家');
      await Promise.all([loadOverview(), loadPlayers(page, query, guildFilter)]);
    } catch (e: any) { toast(`删除失败：${e.message}`); }
  };

  const totalPages = Math.max(1, Math.ceil((playersData.total ?? 0) / (playersData.limit ?? 30)));

  return (
    <div className="admin-panels">
      {overview && (
        <>
          <div className="admin-grid">
            <div className="admin-stat"><span>人机玩家数</span><b className="mono">{fmt(overview.summary.botCount)}</b></div>
            <div className="admin-stat"><span>人机公会数</span><b className="mono">{fmt(overview.summary.botGuildCount)}</b></div>
            <div className="admin-stat"><span>人机等级区间</span><b className="mono">{overview.summary.minLevel} ~ {overview.summary.maxLevel}</b></div>
            <div className="admin-stat"><span>主流真人锚点等级</span><b className="mono">{fmt(overview.status.mainstreamAnchorLevel)}</b></div>
            <div className="admin-stat"><span>运行状态</span><b className="mono">{overview.status.enabled ? '运行中' : '已暂停'}</b></div>
          </div>

          <section className="admin-panel">
            <div className="admin-toolbar">
              <div className="segmented-control">
                <button type="button" aria-pressed={subTab === 'guilds'} onClick={() => setSubTab('guilds')}>人机公会 ({overview.summary.botGuildCount})</button>
                <button type="button" aria-pressed={subTab === 'players'} onClick={() => setSubTab('players')}>人机玩家 ({overview.summary.botCount})</button>
              </div>
              <button className={overview.status.enabled ? 'danger-button' : 'primary-button'} type="button" disabled={busy} onClick={toggleRunning}>
                {overview.status.enabled ? '暂停人机模拟' : '恢复人机模拟'}
              </button>
              <button className="secondary-button" type="button" disabled={busy} onClick={syncNow}>
                {busy ? '处理中…' : '立即同步成长并执行钓鱼'}
              </button>
            </div>
          </section>
        </>
      )}

      {subTab === 'guilds' && overview && (
        <section className="admin-panel">
          <h3>人机公会列表</h3>
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead><tr><th>公会名称</th><th>简称</th><th>等级</th><th>成员数</th><th>公会资金</th><th>操作</th></tr></thead>
              <tbody>
                {overview.guilds.map((g: any) => (
                  <tr key={g.id}>
                    <td>{g.name}</td>
                    <td>[{g.tag}]</td>
                    <td className="mono">{g.level}</td>
                    <td className="mono">{g.memberCount}</td>
                    <td className="gold-text mono">{fmt(g.treasuryGold)}</td>
                    <td className="admin-row-actions">
                      <button className="secondary-button" type="button" onClick={() => { setGuildFilter(g.id); setPage(1); setSubTab('players'); void loadPlayers(1, query, g.id); }}>查看成员</button>
                      <button className="secondary-button" type="button" onClick={() => editGuild(g)}>编辑</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {subTab === 'players' && (
        <section className="admin-panel">
          <h3>人机玩家列表</h3>
          <div className="admin-toolbar" style={{ marginBottom: 10 }}>
            <input placeholder="搜索人机昵称 / ID" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { setPage(1); void loadPlayers(1, query, guildFilter); } }} />
            <select value={guildFilter} onChange={(e) => { setGuildFilter(e.target.value); setPage(1); void loadPlayers(1, query, e.target.value); }}>
              <option value="">全部人机公会</option>
              {overview?.guilds?.map((g: any) => <option key={g.id} value={g.id}>[{g.tag}] {g.name}</option>)}
            </select>
            <button className="secondary-button" type="button" onClick={() => { setPage(1); void loadPlayers(1, query, guildFilter); }}>筛选</button>
          </div>
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead><tr><th>ID</th><th>昵称</th><th>所属公会</th><th>等级</th><th>基础属性 (力/智/运/耐)</th><th>当前地图</th><th>总抛竿</th><th>操作</th></tr></thead>
              <tbody>
                {playersData.items.map((p: any) => (
                  <tr key={p.id}>
                    <td className="mono">#{p.publicId}</td>
                    <td>{p.nickname}</td>
                    <td>{p.guildTag ? `[${p.guildTag}] ${p.guildName}` : p.guildName}</td>
                    <td className="mono">{p.level}</td>
                    <td className="mono">{p.baseStrength}/{p.baseIntelligence}/{p.baseLuck}/{p.baseEndurance}</td>
                    <td className="mono">{p.currentBiomeId}</td>
                    <td className="mono">{fmt(p.totalCasts)}</td>
                    <td className="admin-row-actions">
                      <button className="secondary-button" type="button" onClick={() => editBotPlayer(p)}>编辑</button>
                      <button className="danger-button" type="button" onClick={() => removeBotPlayer(p)}>删除</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="admin-toolbar" style={{ marginTop: 10 }}>
            <button className="secondary-button" type="button" disabled={page <= 1} onClick={() => { const next = page - 1; setPage(next); void loadPlayers(next, query, guildFilter); }}>上一页</button>
            <span className="mono">第 {page} / {totalPages} 页（共 {playersData.total} 名）</span>
            <button className="secondary-button" type="button" disabled={page >= totalPages} onClick={() => { const next = page + 1; setPage(next); void loadPlayers(next, query, guildFilter); }}>下一页</button>
          </div>
        </section>
      )}
    </div>
  );
}

export function AdminRmtTab({ toast }: { toast: Toast }) {
  const [minRatio, setMinRatio] = useState('5');
  const [minGross, setMinGross] = useState('100000');
  const [assetType, setAssetType] = useState<'all' | 'fish' | 'gear' | 'item'>('all');
  const [status, setStatus] = useState<'all' | 'pending' | 'handled'>('all');
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [selected, setSelected] = useState<any>(null);
  const [target, setTarget] = useState<'seller' | 'buyer' | 'both'>('seller');
  const [fineBase, setFineBase] = useState<'gross' | 'excess'>('gross');
  const [fineMultiplier, setFineMultiplier] = useState('2');
  const [closeMarket, setCloseMarket] = useState(true);
  const [banAccount, setBanAccount] = useState(false);
  const [banReason, setBanReason] = useState('倒金违规');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({
        minRatio: String(Math.max(1, Number(minRatio) || 5)),
        minGross: String(Math.max(0, Number(minGross) || 0)),
        assetType,
        status,
        limit: '150',
      });
      setData(await apiGet<any>(`/api/admin/rmt/reviews?${params.toString()}`));
      setError('');
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assetType, status]);

  const previewFine = () => {
    if (!selected) return 0;
    const mult = Number(fineMultiplier);
    if (!Number.isFinite(mult) || mult <= 0) return 0;
    const base = fineBase === 'excess' ? Number(selected.excessGold ?? 0) : Number(selected.gross ?? 0);
    return Math.round(base * mult);
  };

  const submitAction = async (ignoreOnly: boolean, tradeItem?: any) => {
    const item = tradeItem ?? selected;
    if (!item) return;
    if (ignoreOnly && !window.confirm(`确认忽略这笔 ${item.assetName}（溢价 ${item.priceRatio}x）？`)) return;
    const mult = Number(fineMultiplier);
    if (!ignoreOnly && (!Number.isFinite(mult) || mult < 0 || mult > 100)) {
      toast('罚款倍数必须在 0 到 100 之间');
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiPost<any>(`/api/admin/rmt/trades/${item.id}/action`, ignoreOnly ? {
        ignoreOnly: true,
      } : {
        target,
        fineMultiplier: mult,
        fineBase,
        closeMarket,
        banAccount,
        banReason,
        note,
        ignoreOnly: false,
      });
      toast(ignoreOnly ? '已标记忽略' : `处置完成，罚款 ${fmt(res.fineAmount ?? 0)} 金币`);
      setSelected(null);
      await load();
    } catch (e: any) {
      toast(`操作失败：${e.message}`);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="admin-panels">
      <section className="admin-panel">
        <h3>倒金检测筛选</h3>
        <div className="admin-toolbar" style={{ flexWrap: 'wrap', gap: 10 }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            最低溢价倍数
            <input type="number" min="1" step="0.5" style={{ width: 90 }} value={minRatio} onChange={(e) => setMinRatio(e.target.value)} />
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            最低成交额
            <input type="number" min="0" step="10000" style={{ width: 120 }} value={minGross} onChange={(e) => setMinGross(e.target.value)} />
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            类型
            <select value={assetType} onChange={(e) => setAssetType(e.target.value as any)}>
              <option value="all">全部</option>
              <option value="fish">鱼获</option>
              <option value="gear">装备</option>
              <option value="item">道具</option>
            </select>
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            状态
            <select value={status} onChange={(e) => setStatus(e.target.value as any)}>
              <option value="all">全部</option>
              <option value="pending">待审查</option>
              <option value="handled">已处置/忽略</option>
            </select>
          </label>
          <button className="primary-button" type="button" onClick={load} disabled={loading}>检索异常交易</button>
          {data?.summary && (
            <span className="muted mono" style={{ marginLeft: 'auto' }}>
              异常共 {data.summary.totalFlagged} 笔 · 待审查 {data.summary.pendingCount} · 已处理 {data.summary.handledCount}
            </span>
          )}
        </div>
        {error && <div className="operation-error">{error}</div>}
      </section>

      {selected && (
        <section className="admin-panel" style={{ borderColor: 'var(--coral, #e05252)' }}>
          <h3>处置异常交易：<RmtAsset item={selected} />（成交 {fmt(selected.gross)} / 参考 {fmt(selected.refTotalValue)} · {selected.priceRatio}x）</h3>
          <div className="admin-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))' }}>
            <label>处罚对象
              <select value={target} onChange={(e) => setTarget(e.target.value as any)}>
                <option value="seller">卖家（{selected.seller.nickname} · 当前金币 {fmt(selected.seller.gold)}）</option>
                <option value="buyer">买家（{selected.buyer.nickname} · 当前金币 {fmt(selected.buyer.gold)}）</option>
                <option value="both">买卖双方均处罚</option>
              </select>
            </label>
            <label>罚款基数
              <select value={fineBase} onChange={(e) => setFineBase(e.target.value as any)}>
                <option value="gross">成交总额（{fmt(selected.gross)}）</option>
                <option value="excess">溢价差额（{fmt(selected.excessGold)}）</option>
              </select>
            </label>
            <label>罚款倍数（支持小数，0 为不罚款）
              <input type="number" min="0" max="100" step="0.1" value={fineMultiplier} onChange={(e) => setFineMultiplier(e.target.value)} />
            </label>
            <label>封禁原因
              <input value={banReason} onChange={(e) => setBanReason(e.target.value)} placeholder="倒金违规" />
            </label>
            <label>审查备注
              <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="可选备注" />
            </label>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 16, marginTop: 12 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <input type="checkbox" checked={closeMarket} onChange={(e) => setCloseMarket(e.target.checked)} />
              关闭市场交易权限
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--coral, #e05252)' }}>
              <input type="checkbox" checked={banAccount} onChange={(e) => setBanAccount(e.target.checked)} />
              封禁账号（踢出登录并禁用交易）
            </label>
            <span className="gold-text mono">
              预计扣除金币：{fmt(previewFine())}（允许扣成负数）
            </span>
          </div>
          <div className="admin-row-actions" style={{ marginTop: 12 }}>
            <button className="danger-button" type="button" disabled={submitting} onClick={() => submitAction(false)}>确认执行处罚</button>
            <button className="secondary-button" type="button" disabled={submitting} onClick={() => setSelected(null)}>取消</button>
          </div>
        </section>
      )}

      <section className="admin-panel">
        <h3>倒金审查名单</h3>
        <div className="admin-table-wrap">
          <table className="admin-table">
            <thead>
              <tr>
                <th>时间</th>
                <th>物品</th>
                <th>数量×单价</th>
                <th>成交额 / 参考价</th>
                <th>溢价倍数</th>
                <th>卖家（当前金币/状态）</th>
                <th>买家（当前金币/状态）</th>
                <th>审查状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {(data?.items ?? []).length === 0 ? (
                <tr><td colSpan={9} className="muted" style={{ textAlign: 'center', padding: 20 }}>{loading ? '正在检索...' : '当前阈值下无异常倒金交易'}</td></tr>
              ) : (data?.items ?? []).map((item: any) => (
                <tr key={item.id}>
                  <td className="mono">{item.createdAt?.slice(0, 19).replace('T', ' ')}</td>
                  <td><RmtAsset item={item} /> <span className="muted">({({ fish: '鱼获', gear: '装备', item: '道具' } as Record<string, string>)[item.assetType] || item.assetType})</span></td>
                  <td className="mono">{item.quantity} × {fmt(item.unitPrice)}</td>
                  <td className="mono"><span className="gold-text">{fmt(item.gross)}</span> / {fmt(item.refTotalValue)}</td>
                  <td className="mono" style={{ color: item.priceRatio >= 10 ? 'var(--coral, #e05252)' : undefined, fontWeight: 700 }}>{item.priceRatio}x</td>
                  <td>
                    <div>{item.seller.nickname} <span className="muted mono">#{item.seller.publicId}</span></div>
                    <div className="mono muted">{fmt(item.seller.gold)} · {item.seller.isBanned ? '已封号' : item.seller.marketAccessStatus === 'disabled' ? '禁交易' : '正常'}</div>
                  </td>
                  <td>
                    <div>{item.buyer.nickname} <span className="muted mono">#{item.buyer.publicId}</span></div>
                    <div className="mono muted">{fmt(item.buyer.gold)} · {item.buyer.isBanned ? '已封号' : item.buyer.marketAccessStatus === 'disabled' ? '禁交易' : '正常'}</div>
                  </td>
                  <td className="mono">
                    {item.reviewStatus === 'pending'
                      ? '待审查'
                      : item.reviewStatus === 'ignored'
                        ? '已忽略'
                        : `已罚 ${fmt(item.review?.fineAmount ?? 0)} (${item.review?.fineMultiplier ?? 0}x)${item.review?.banAccount ? ' · 已封号' : item.review?.closeMarket ? ' · 已禁交易' : ''}`}
                  </td>
                  <td className="admin-row-actions">
                    {item.reviewStatus === 'pending' && <button className="primary-button" type="button" disabled={submitting} onClick={() => { setSelected(item); setNote(''); }}>处置</button>}
                    {item.reviewStatus === 'pending' && (
                      <button className="secondary-button" type="button" onClick={() => submitAction(true, item)}>忽略</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

