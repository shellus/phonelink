import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Check, Copy, MessageSquarePlus, Phone, RefreshCw, Search, Send, X } from 'lucide-react';
import { useClient } from '../lib/client';
import { copyText, extractVerificationCode, formatRelativeTime } from '../lib/format';
import type { NumberProfile, SmsMessage, SmsReceipt, SwitchProfileResult } from '../lib/types';
import { ProfilePicker } from '../components/ProfilePicker';

const QUERY_STORAGE_KEY = 'phonelink:sms-query:v2';

function formatLocalTag(m: SmsMessage): string {
  if (m.localLabel) return m.localLabel;
  if (m.localNumber) return m.localNumber;
  if (m.subscriptionId > 0) return `SIM #${m.subscriptionId}`;
  return '归属未知';
}

function resolveProfileForMessage(msg: SmsMessage, profiles: NumberProfile[]): NumberProfile | null {
  return (
    (msg.localProfileId && profiles.find(p => p.id === msg.localProfileId)) ||
    (msg.localIccid && profiles.find(p => p.iccid && p.iccid.toUpperCase() === msg.localIccid!.toUpperCase())) ||
    (msg.subscriptionId > 0 && profiles.find(p => p.subscriptionId === msg.subscriptionId)) ||
    null
  );
}

interface SmsThreadItem {
  key: string;
  number: string;
  latest: SmsMessage;
  count: number;
}

export function SmsPage() {
  const navigate = useNavigate();
  const { wsStatus, activeHost, activeHostId, apiFetch, requestHost, onSmsEvent } = useClient();
  const [searchParams, setSearchParams] = useSearchParams();

  useEffect(() => {
    const q = searchParams.get('q') || '';
    const profile = searchParams.get('profile') || '';
    const hasFilter = Boolean(q || profile);
    const hasTransient = Boolean(
      searchParams.get('thread') || searchParams.get('smsId') || searchParams.get('compose') || searchParams.get('to')
    );
    if (hasFilter) {
      const p = new URLSearchParams();
      if (q) p.set('q', q);
      if (profile) p.set('profile', profile);
      try {
        localStorage.setItem(QUERY_STORAGE_KEY, p.toString());
      } catch {}
    } else if (!hasTransient && [...searchParams.keys()].length === 0) {
      try {
        const saved = localStorage.getItem(QUERY_STORAGE_KEY);
        if (saved) setSearchParams(new URLSearchParams(saved), { replace: true });
      } catch {}
    }
  }, [searchParams, setSearchParams]);

  const appliedQ = searchParams.get('q') || '';
  const appliedProfile = searchParams.get('profile') || '';
  const activeThreadParam = searchParams.get('thread') || '';
  const activeSmsIdParam = searchParams.get('smsId') || '';
  const activeSmsId = /^\d+$/.test(activeSmsIdParam) ? Number(activeSmsIdParam) : 0;
  const composeMode = searchParams.get('compose') === '1';

  const [searchOpen, setSearchOpen] = useState(false);
  const [draftQ, setDraftQ] = useState(appliedQ);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => setDraftQ(appliedQ), [appliedQ]);

  const profiles = useMemo(() => activeHost?.profiles ?? [], [activeHost?.profiles]);
  const online = wsStatus === 'online' && Boolean(activeHost?.connected);

  const [messages, setMessages] = useState<SmsMessage[]>([]);
  const [nextId, setNextId] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [copiedKey, setCopiedKey] = useState('');

  // Thread view state
  const [threadMessages, setThreadMessages] = useState<SmsMessage[]>([]);
  const [threadLoading, setThreadLoading] = useState(false);
  const [resolvedSms, setResolvedSms] = useState<SmsMessage | null>(null);
  const threadEndRef = useRef<HTMLDivElement | null>(null);

  // Compose view state
  const [composeNumber, setComposeNumber] = useState('');
  const [composeBody, setComposeBody] = useState('');
  const [composeProfileId, setComposeProfileId] = useState('');
  const [composeSwitching, setComposeSwitching] = useState(false);
  const [composeConfirm, setComposeConfirm] = useState(false);
  const [composeSending, setComposeSending] = useState(false);
  const [composeFeedback, setComposeFeedback] = useState('');

  // Reply bar inside Thread view
  const [replyBody, setReplyBody] = useState('');
  const [replyProfileId, setReplyProfileId] = useState('');
  const [replyManualRequired, setReplyManualRequired] = useState(false);
  const [replyNotice, setReplyNotice] = useState('');
  const [replySwitching, setReplySwitching] = useState(false);
  const [replyConfirm, setReplyConfirm] = useState(false);
  const [replySending, setReplySending] = useState(false);
  const [replyFeedback, setReplyFeedback] = useState('');

  const [receipts, setReceipts] = useState<SmsReceipt[]>([]);
  const lastSentId = useRef('');
  const confirmTimer = useRef<number | null>(null);

  // Pre-fill `to` when deep-linked from CallsPage
  useEffect(() => {
    const to = searchParams.get('to');
    if (to) setComposeNumber(to);
  }, [searchParams]);

  // Default active profile for compose
  useEffect(() => {
    if (!profiles.length) {
      setComposeProfileId('');
      return;
    }
    if (!composeProfileId || !profiles.some(p => p.id === composeProfileId)) {
      const firstActive = profiles.find(p => p.active) ?? profiles[0];
      setComposeProfileId(firstActive.id);
    }
  }, [profiles, composeProfileId, activeHostId]);

  const loadSms = useCallback(
    async ({ beforeId = 0, sync = false } = {}) => {
      if (!activeHostId) return;
      setLoading(true);
      setError('');
      try {
        const params = new URLSearchParams({ limit: '50' });
        if (beforeId > 0) params.set('beforeId', String(beforeId));
        if (appliedQ) params.set('q', appliedQ);
        if (appliedProfile) params.set('localProfileId', appliedProfile);
        if (sync && online) params.set('sync', '1');
        const res = await apiFetch<{ messages: SmsMessage[]; nextId: number }>(
          `/api/hosts/${encodeURIComponent(activeHostId)}/sms?${params.toString()}`
        );
        setMessages(prev => {
          const merged = beforeId > 0 ? [...prev, ...res.messages] : res.messages;
          return [...new Map(merged.map(m => [m.id, m])).values()].sort((a, b) => b.date - a.date || b.id - a.id);
        });
        setNextId(res.nextId || 0);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [activeHostId, apiFetch, appliedQ, appliedProfile, online]
  );

  useEffect(() => {
    void loadSms();
  }, [loadSms]);

  // Group flat messages into conversations by sender/recipient number
  const threads = useMemo<SmsThreadItem[]>(() => {
    const map = new Map<string, SmsThreadItem>();
    for (const m of messages) {
      const key = m.number?.trim() || `#${m.id}`;
      const existing = map.get(key);
      if (!existing) {
        map.set(key, { key, number: m.number || '', latest: m, count: 1 });
      } else {
        existing.count += 1;
        if (m.date > existing.latest.date || (m.date === existing.latest.date && m.id > existing.latest.id)) {
          existing.latest = m;
        }
      }
    }
    return [...map.values()].sort((a, b) => b.latest.date - a.latest.date || b.latest.id - a.latest.id);
  }, [messages]);

  // If deep-linked via ?smsId=<id> (from notification), resolve its number to open the thread directly
  useEffect(() => {
    if (!activeSmsId || activeThreadParam || !activeHostId) {
      setResolvedSms(null);
      return;
    }
    const localMatch = messages.find(m => m.id === activeSmsId);
    if (localMatch) {
      setResolvedSms(localMatch);
      return;
    }
    let alive = true;
    void apiFetch<{ message: SmsMessage }>(`/api/hosts/${encodeURIComponent(activeHostId)}/sms/${activeSmsId}`)
      .then(res => {
        if (alive && res.message) setResolvedSms(res.message);
      })
      .catch(() => {
        if (alive) setResolvedSms(null);
      });
    return () => {
      alive = false;
    };
  }, [activeSmsId, activeThreadParam, activeHostId, apiFetch, messages]);

  const activeThreadNumber = activeThreadParam || resolvedSms?.number || '';
  const inThreadView = Boolean(activeThreadParam || activeSmsId > 0);

  // Load full conversation messages when entering a thread
  useEffect(() => {
    if (!inThreadView || !activeHostId) {
      setThreadMessages([]);
      return;
    }
    if (!activeThreadNumber) {
      if (resolvedSms) setThreadMessages([resolvedSms]);
      return;
    }
    let alive = true;
    setThreadLoading(true);
    const params = new URLSearchParams({ limit: '50', number: activeThreadNumber });
    void apiFetch<{ messages: SmsMessage[] }>(
      `/api/hosts/${encodeURIComponent(activeHostId)}/sms?${params.toString()}`
    )
      .then(res => {
        if (!alive) return;
        const merged = resolvedSms ? [...res.messages, resolvedSms] : res.messages;
        const sorted = [...new Map(merged.map(m => [m.id, m])).values()].sort(
          (a, b) => a.date - b.date || a.id - b.id
        );
        setThreadMessages(sorted);
      })
      .catch(() => {
        if (alive && resolvedSms) setThreadMessages([resolvedSms]);
      })
      .finally(() => {
        if (alive) setThreadLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [inThreadView, activeThreadNumber, activeHostId, apiFetch, resolvedSms]);

  // Auto-select original SIM for reply based on latest message in thread
  const latestInThread = threadMessages.length > 0 ? threadMessages[threadMessages.length - 1] : resolvedSms;
  useEffect(() => {
    if (!inThreadView || !latestInThread) return;
    setReplyConfirm(false);
    setReplyFeedback('');
    const matched = resolveProfileForMessage(latestInThread, profiles);
    if (matched) {
      setReplyManualRequired(false);
      setReplyProfileId(matched.id);
      setReplyNotice(
        matched.active
          ? ''
          : `原卡「${matched.label}」未激活，需先切换`
      );
    } else {
      setReplyManualRequired(true);
      setReplyProfileId('');
      setReplyNotice('原卡归属未知，请先选择发信本机号码');
    }
  }, [inThreadView, latestInThread?.id, profiles]);

  // Auto scroll thread to bottom (or highlighted smsId)
  useEffect(() => {
    if (!inThreadView || !threadMessages.length) return;
    window.setTimeout(() => {
      threadEndRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
    }, 30);
  }, [inThreadView, threadMessages.length, activeThreadNumber]);

  // Realtime WS updates
  useEffect(
    () =>
      onSmsEvent(evt => {
        if (evt.hostId !== activeHostId) return;
        if (evt.type === 'sms') {
          const matchesQ = !appliedQ || evt.message.body.includes(appliedQ) || evt.message.number.includes(appliedQ);
          const matchesProfile = !appliedProfile || evt.message.localProfileId === appliedProfile;
          if (matchesQ && matchesProfile) {
            setMessages(prev => [evt.message, ...prev.filter(m => m.id !== evt.message.id)]);
          }
          if (inThreadView && activeThreadNumber && evt.message.number === activeThreadNumber) {
            setThreadMessages(prev =>
              [...prev.filter(m => m.id !== evt.message.id), evt.message].sort((a, b) => a.date - b.date || a.id - b.id)
            );
          }
        } else if (evt.type === 'sms_status') {
          setReceipts(prev =>
            [...prev.filter(r => r.id !== evt.receipt.id || r.phase !== evt.receipt.phase || r.part !== evt.receipt.part), evt.receipt].slice(-50)
          );
          if (evt.receipt.phase === 'sent') void loadSms({ sync: true });
        }
      }),
    [onSmsEvent, activeHostId, appliedQ, appliedProfile, loadSms, inThreadView, activeThreadNumber]
  );

  const updateQuery = (mutate: (next: URLSearchParams) => void, replace = false) => {
    const next = new URLSearchParams(searchParams);
    mutate(next);
    setSearchParams(next, { replace });
  };

  const openThread = (number: string, fallbackId?: number) => {
    updateQuery(next => {
      if (number) {
        next.set('thread', number);
        next.delete('smsId');
      } else if (fallbackId) {
        next.set('smsId', String(fallbackId));
      }
    });
  };

  const closeSubView = () => {
    if (window.history.length > 1) {
      navigate(-1);
    } else {
      updateQuery(next => {
        next.delete('thread');
        next.delete('smsId');
        next.delete('compose');
        next.delete('to');
      }, true);
    }
  };

  const openCompose = () => {
    setComposeFeedback('');
    setComposeConfirm(false);
    updateQuery(next => next.set('compose', '1'));
  };

  const applySearch = () => {
    const clean = draftQ.trim();
    updateQuery(next => {
      if (clean) next.set('q', clean);
      else next.delete('q');
    });
  };

  const applyProfileFilter = (profileId: string) => {
    updateQuery(next => {
      if (profileId) next.set('profile', profileId);
      else next.delete('profile');
    });
  };

  const clearFilters = () => {
    setDraftQ('');
    updateQuery(next => {
      next.delete('q');
      next.delete('profile');
    });
    try {
      localStorage.removeItem(QUERY_STORAGE_KEY);
    } catch {}
  };

  const handleCopy = async (key: string, text: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (await copyText(text)) {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(prev => (prev === key ? '' : prev)), 1800);
    }
  };

  const handleSwitchProfile = async (profileId: string): Promise<SwitchProfileResult> => {
    if (!activeHostId) throw new Error('未选择设备线路');
    return apiFetch<SwitchProfileResult>(
      `/api/hosts/${encodeURIComponent(activeHostId)}/profiles/${encodeURIComponent(profileId)}/switch`,
      {
        method: 'POST',
        body: JSON.stringify({ confirm: true }),
        timeoutMs: 90000,
      }
    );
  };

  const sendSmsMessage = async ({
    targetNumber,
    text,
    profileId,
    confirm,
    setConfirm,
    setSending,
    setFeedback,
    onSuccess,
  }: {
    targetNumber: string;
    text: string;
    profileId: string;
    confirm: boolean;
    setConfirm: (v: boolean) => void;
    setSending: (v: boolean) => void;
    setFeedback: (v: string) => void;
    onSuccess: () => void;
  }) => {
    if (!activeHostId || !online || !text.trim()) return;
    if (!confirm) {
      setConfirm(true);
      if (confirmTimer.current) clearTimeout(confirmTimer.current);
      confirmTimer.current = window.setTimeout(() => setConfirm(false), 4000);
      return;
    }
    setConfirm(false);
    setSending(true);
    setFeedback('');
    try {
      const args: { number: string; body: string; profileId?: string } = {
        number: targetNumber.trim(),
        body: text,
      };
      if (profileId) args.profileId = profileId;
      const res = await requestHost(activeHostId, { op: 'send', args });
      if (!res.ok) {
        setFeedback(res.error || '发送失败');
        return;
      }
      lastSentId.current = res.id;
      onSuccess();
      setFeedback(`已提交 ${res.data?.parts ?? 1} 段短信`);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const receiptSummary = receipts
    .filter(r => r.id === lastSentId.current)
    .map(r => {
      const label = r.phase === 'sent' ? '发送' : '送达';
      const detail =
        r.phase === 'sent'
          ? r.resultCode === -1
            ? '成功'
            : `失败 (${r.resultCode})`
          : r.resultCode !== -1
            ? `报告失败 (${r.resultCode})`
            : r.deliveryStatus === 0
              ? '已送达'
              : `已回报 (${r.deliveryStatus ?? -1})`;
      return `${label} ${r.part + 1}/${r.parts}: ${detail}`;
    })
    .join('；');

  // --- Full-screen Conversation Page ---
  if (inThreadView) {
    const replyProfile = profiles.find(p => p.id === replyProfileId) ?? null;
    const canReplySend = profiles.length === 0 || (!replyManualRequired && Boolean(replyProfile?.active));
    return (
      <div className="subpage">
        <header className="page-header">
          <div className="page-header__left">
            <button type="button" className="icon-btn" aria-label="返回短信列表" onClick={closeSubView}>
              <ArrowLeft size={20} />
            </button>
            <div style={{ minWidth: 0 }}>
              <h1 className="page-header__title mono" style={{ fontSize: 17 }}>
                {activeThreadNumber || '未知号码'}
              </h1>
            </div>
          </div>
          <div className="page-header__actions">
            {activeThreadNumber && (
              <button
                type="button"
                className="icon-btn"
                title="呼叫此号码"
                onClick={() => navigate(`/?number=${encodeURIComponent(activeThreadNumber)}`)}
              >
                <Phone size={18} />
              </button>
            )}
          </div>
        </header>

        <div className="chat-stream">
          {threadLoading && threadMessages.length === 0 ? (
            <div className="empty-state">正在加载对话…</div>
          ) : threadMessages.length === 0 ? (
            <div className="empty-state">暂无往来消息</div>
          ) : (
            threadMessages.map(item => {
              const otp = extractVerificationCode(item.body);
              const otpKey = `chat-otp-${item.id}`;
              const copyKey = `chat-body-${item.id}`;
              const isOut = item.type === 2;
              return (
                <div
                  key={item.id}
                  className={`bubble ${isOut ? 'bubble--out' : 'bubble--in'} ${
                    activeSmsId > 0 && item.id === activeSmsId ? 'bubble--current' : ''
                  }`}
                >
                  <div className="bubble__text">{item.body}</div>
                  <div className="bubble__footer">
                    <span className="bubble__meta">
                      {formatRelativeTime(item.date)} · {formatLocalTag(item)}
                    </span>
                    <span className="row" style={{ gap: 6 }}>
                      {otp && (
                        <button
                          type="button"
                          className="otp-chip otp-chip--sm"
                          onClick={e => void handleCopy(otpKey, otp, e)}
                        >
                          {copiedKey === otpKey ? <Check size={11} /> : <Copy size={11} />}
                          <span className="mono">{copiedKey === otpKey ? '已复制' : otp}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="bubble__copy"
                        onClick={e => void handleCopy(copyKey, item.body, e)}
                        title="复制全文"
                      >
                        {copiedKey === copyKey ? '已复制' : '复制'}
                      </button>
                    </span>
                  </div>
                </div>
              );
            })
          )}
          <div ref={threadEndRef} />
        </div>

        {activeThreadNumber && (
          <div className="chat-composer">
            <ProfilePicker
              id="reply-profile"
              profiles={profiles}
              selectedId={replyProfileId}
              onChange={id => {
                setReplyManualRequired(false);
                setReplyProfileId(id);
              }}
              online={online}
              switchCapability={activeHost?.switchCapability}
              onSwitchConfirm={handleSwitchProfile}
              onSwitchingChange={setReplySwitching}
              actionLabel="回复短信"
              placeholderOption="请选择发信本机号码"
              compact
            />
            {replyNotice && (
              <p className="muted" style={{ fontSize: 12, color: 'var(--warn)' }}>
                {replyNotice}
              </p>
            )}
            <div className="chat-composer__row">
              <textarea
                className="textarea chat-composer__input"
                rows={1}
                maxLength={2000}
                placeholder={`发送至 ${activeThreadNumber}…`}
                value={replyBody}
                onChange={e => {
                  setReplyBody(e.target.value);
                  setReplyConfirm(false);
                }}
              />
              <button
                type="button"
                className={`btn btn--sm ${replyConfirm ? 'btn--pending' : ''}`}
                disabled={!online || replySending || replySwitching || !canReplySend || !replyBody.trim()}
                onClick={() =>
                  void sendSmsMessage({
                    targetNumber: activeThreadNumber,
                    text: replyBody,
                    profileId: replyProfileId,
                    confirm: replyConfirm,
                    setConfirm: setReplyConfirm,
                    setSending: setReplySending,
                    setFeedback: setReplyFeedback,
                    onSuccess: () => setReplyBody(''),
                  })
                }
              >
                <Send size={15} />
                {replySending ? '发送中' : replyConfirm ? '确认' : '发送'}
              </button>
            </div>
            {(replyFeedback || receiptSummary) && (
              <p className="muted" role="status" style={{ fontSize: 12 }}>
                {replyFeedback}
                {receiptSummary ? ` · ${receiptSummary}` : ''}
              </p>
            )}
          </div>
        )}
      </div>
    );
  }

  // --- Full-screen Compose New SMS Page ---
  if (composeMode) {
    const composeNumberValid = /^\+?[0-9]{3,20}$/.test(composeNumber.trim());
    const composeProfile = profiles.find(p => p.id === composeProfileId) ?? null;
    const canComposeSend = profiles.length === 0 || Boolean(composeProfile?.active);

    return (
      <div className="subpage">
        <header className="page-header">
          <div className="page-header__left">
            <button type="button" className="icon-btn" aria-label="返回短信列表" onClick={closeSubView}>
              <ArrowLeft size={20} />
            </button>
            <h1 className="page-header__title">写新短信</h1>
          </div>
        </header>

        <div className="subpage__body">
          <ProfilePicker
            id="compose-profile"
            label="发信本机号码"
            profiles={profiles}
            selectedId={composeProfileId}
            onChange={setComposeProfileId}
            online={online}
            switchCapability={activeHost?.switchCapability}
            onSwitchConfirm={handleSwitchProfile}
            onSwitchingChange={setComposeSwitching}
            actionLabel="发送短信"
            compact
          />
          <div className="field">
            <label htmlFor="compose-number">收件号码</label>
            <input
              id="compose-number"
              className="input mono"
              type="tel"
              autoComplete="off"
              maxLength={21}
              placeholder="输入号码，可带 +"
              value={composeNumber}
              onChange={e => {
                setComposeNumber(e.target.value);
                setComposeConfirm(false);
              }}
            />
          </div>
          <div className="field">
            <label htmlFor="compose-body">短信内容（{composeBody.length}/2000）</label>
            <textarea
              id="compose-body"
              className="textarea"
              rows={5}
              maxLength={2000}
              placeholder="输入短信正文"
              value={composeBody}
              onChange={e => {
                setComposeBody(e.target.value);
                setComposeConfirm(false);
              }}
            />
          </div>
          <button
            type="button"
            className={`btn btn--full ${composeConfirm ? 'btn--pending' : ''}`}
            disabled={
              !online ||
              composeSending ||
              composeSwitching ||
              !composeNumberValid ||
              !canComposeSend ||
              !composeBody.trim()
            }
            onClick={() =>
              void sendSmsMessage({
                targetNumber: composeNumber,
                text: composeBody,
                profileId: composeProfileId,
                confirm: composeConfirm,
                setConfirm: setComposeConfirm,
                setSending: setComposeSending,
                setFeedback: setComposeFeedback,
                onSuccess: () => {
                  const target = composeNumber.trim();
                  setComposeBody('');
                  updateQuery(next => {
                    next.delete('compose');
                    next.delete('to');
                    next.set('thread', target);
                  }, true);
                },
              })
            }
          >
            <Send size={15} />
            {composeSending
              ? '提交中…'
              : composeConfirm
                ? `再次点击确认发送至 ${composeNumber.trim()}`
                : '发送短信'}
          </button>
          {(composeFeedback || receiptSummary) && (
            <p className="muted" role="status" style={{ fontSize: 12.5 }}>
              {composeFeedback}
              {receiptSummary ? ` · ${receiptSummary}` : ''}
            </p>
          )}
        </div>
      </div>
    );
  }

  // --- Main Conversation List ---
  const hasActiveFilter = Boolean(appliedQ || appliedProfile);
  const activeProfileLabel = profiles.find(p => p.id === appliedProfile)?.label || appliedProfile;

  return (
    <>
      <header className="page-header">
        <div className="page-header__left">
          <h1 className="page-header__title">短信</h1>
        </div>
        <div className="page-header__actions">
          <button
            type="button"
            className={`icon-btn ${searchOpen || hasActiveFilter ? 'icon-btn--active' : ''}`}
            aria-label="搜索与筛选"
            title="搜索与筛选"
            onClick={() => {
              setSearchOpen(prev => {
                const next = !prev;
                if (next) window.setTimeout(() => searchInputRef.current?.focus(), 60);
                return next;
              });
            }}
          >
            <Search size={18} />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="同步短信"
            title="同步最新短信"
            disabled={loading}
            onClick={() => void loadSms({ sync: online })}
          >
            <RefreshCw size={18} />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="写新短信"
            title="写新短信"
            onClick={openCompose}
          >
            <MessageSquarePlus size={19} />
          </button>
        </div>
      </header>

      {searchOpen && (
        <form
          className="search-drawer"
          onSubmit={e => {
            e.preventDefault();
            applySearch();
          }}
        >
          <div className="row" style={{ gap: 6 }}>
            <input
              ref={searchInputRef}
              className="input"
              style={{ flex: 1 }}
              placeholder="搜索号码或正文，回车生效"
              value={draftQ}
              onChange={e => setDraftQ(e.target.value)}
              onBlur={applySearch}
            />
            <button type="submit" className="btn btn--sm">
              搜索
            </button>
          </div>
          {profiles.length > 0 && (
            <div className="chip-strip">
              <button
                type="button"
                className={`sim-chip ${!appliedProfile ? 'sim-chip--selected' : ''}`}
                onClick={() => applyProfileFilter('')}
              >
                全部号码
              </button>
              {profiles.map(p => (
                <button
                  key={p.id}
                  type="button"
                  className={`sim-chip ${appliedProfile === p.id ? 'sim-chip--selected' : ''}`}
                  onClick={() => applyProfileFilter(p.id)}
                >
                  {p.label}
                </button>
              ))}
            </div>
          )}
        </form>
      )}

      {!searchOpen && hasActiveFilter && (
        <div className="filter-summary">
          <span>
            已筛选：
            {appliedProfile ? `本机 ${activeProfileLabel}` : ''}
            {appliedProfile && appliedQ ? ' · ' : ''}
            {appliedQ ? `“${appliedQ}”` : ''}
          </span>
          <button type="button" className="icon-btn icon-btn--sm" onClick={clearFilters} aria-label="清除筛选">
            <X size={14} />
          </button>
        </div>
      )}

      {error && (
        <p className="muted" role="alert" style={{ padding: '10px 16px', color: 'var(--danger)' }}>
          {error}
        </p>
      )}

      {!threads.length ? (
        <div className="empty-state">{loading ? '正在加载对话…' : '暂无短信对话'}</div>
      ) : (
        <ul className="feed-list">
          {threads.map(t => {
            const m = t.latest;
            const otp = extractVerificationCode(m.body);
            const otpKey = `otp-${m.id}`;
            return (
              <li
                key={t.key}
                className="feed-row feed-row--clickable"
                role="button"
                tabIndex={0}
                onClick={() => openThread(t.number, m.id)}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    openThread(t.number, m.id);
                  }
                }}
              >
                <div className="feed-row__top">
                  <span className="feed-row__title">
                    <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {t.number || '未知号码'}
                    </span>
                    <span className="pill">{formatLocalTag(m)}</span>
                    {t.count > 1 && <span className="pill">{t.count}</span>}
                  </span>
                  <span className="feed-row__time">{formatRelativeTime(m.date)}</span>
                </div>
                <div className="sms-preview-row">
                  <p className="sms-preview-clamp">
                    {m.type === 2 ? '我：' : ''}
                    {m.body}
                  </p>
                  {otp && (
                    <button
                      type="button"
                      className="otp-chip"
                      onClick={e => void handleCopy(otpKey, otp, e)}
                      title={`复制验证码 ${otp}`}
                    >
                      {copiedKey === otpKey ? <Check size={12} /> : <Copy size={12} />}
                      <span className="mono">{copiedKey === otpKey ? '已复制' : otp}</span>
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {nextId > 0 && (
        <div className="load-more">
          <button className="btn btn--ghost btn--sm" disabled={loading} onClick={() => void loadSms({ beforeId: nextId })}>
            加载更早对话
          </button>
        </div>
      )}
    </>
  );
}
