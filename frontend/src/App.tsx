import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ShoppingList from './ShoppingList';
import AddItemForm from './AddItemForm';
import SheetTabs from './SheetTabs';
import FeedbackModal from './FeedbackModal';
import { Item, Sheet } from './types';
import {
  FeedbackSubmitPayload,
  FeedbackSubmitResult,
  resolveFeedbackErrorMessage,
} from './utils/feedback';
import {
  DEFAULT_SHEET_ID,
  DEFAULT_SHEET_NAME,
  SHEETS_META_LIST_ID,
  detectSwipeDirection,
  normalizeSheets,
  resolveNextSheetIndex,
} from './utils/sheets';
import {
  applyOptimisticDelete,
  applyOptimisticToggle,
  upsertItem,
} from './utils/optimisticItems';
import {
  areSheetsEqual,
  isSheetCacheStale,
  resolveSearchCoverageStatus,
} from './utils/searchItems';

import liff from '@line/liff';

const apiUrl = 'https://r4qdrukhog.execute-api.ap-northeast-1.amazonaws.com/prod';
const ACTIVE_SHEET_STORAGE_KEY = 'kaimono_active_sheet_id';

const INITIAL_SHEETS: Sheet[] = [
  { id: DEFAULT_SHEET_ID, name: DEFAULT_SHEET_NAME, isDefault: true },
];

function readSavedSheetId(): string {
  try {
    return window.localStorage.getItem(ACTIVE_SHEET_STORAGE_KEY) || DEFAULT_SHEET_ID;
  } catch {
    return DEFAULT_SHEET_ID;
  }
}

function saveActiveSheetId(sheetId: string): void {
  try {
    window.localStorage.setItem(ACTIVE_SHEET_STORAGE_KEY, sheetId);
  } catch {
    // プライベートブラウズ等で保存できない場合は無視
  }
}

const App: React.FC = () => {
  const [sheets, setSheets] = useState<Sheet[]>(INITIAL_SHEETS);
  const [hasLoadedSheets, setHasLoadedSheets] = useState<boolean>(false);
  const [activeSheetId, setActiveSheetId] = useState<string>(readSavedSheetId);
  const [itemsBySheet, setItemsBySheet] = useState<Record<string, Item[]>>({});
  const [lineUserId, setLineUserId] = useState<string>('');
  const [liffError, setLiffError] = useState<string>('');
  const [swipeOffsetX, setSwipeOffsetX] = useState<number>(0);
  const [isFeedbackOpen, setIsFeedbackOpen] = useState<boolean>(false);
  const [sheetsLoadError, setSheetsLoadError] = useState<boolean>(false);
  const [loadedSheetMap, setLoadedSheetMap] = useState<Record<string, boolean>>({});
  const [failedSheetMap, setFailedSheetMap] = useState<Record<string, boolean>>({});
  const [isLoadingAnySheet, setIsLoadingAnySheet] = useState<boolean>(false);

  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const sheetsRef = useRef<Sheet[]>(INITIAL_SHEETS);
  const sheetsRequestSeqRef = useRef<number>(0);
  const itemsRequestSeqRef = useRef<Record<string, number>>({});
  const itemMutationSeqRef = useRef<Record<string, number>>({});
  const itemMutationQueueRef = useRef<Record<string, Promise<void>>>({});
  const pendingMutationsBySheetRef = useRef<Record<string, number>>({});
  const resyncNeededBySheetRef = useRef<Record<string, boolean>>({});
  const loadedSheetsRef = useRef<Record<string, boolean>>({});
  const sheetLoadedAtRef = useRef<Record<string, number>>({});
  const inFlightSheetLoadSeqRef = useRef<Record<string, number>>({});

  sheetsRef.current = sheets;

  useEffect(() => {
    // LIFF 初期化
    const initLiff = async () => {
      try {
        const liffId = import.meta.env.VITE_LIFF_ID || 'YOUR_LIFF_ID';
        await liff.init({ liffId });

        if (liff.isLoggedIn()) {
          const profile = await liff.getProfile();
          console.log('LINE ID:', profile.userId);
          setLineUserId(profile.userId);
        } else {
          console.log('LINE ID: Not Logged In');
          setLineUserId('');
        }
      } catch (error) {
        console.error('LIFF Initialization failed', error);
        setLiffError('LIFF Init Failed');
      }
    };

    initLiff();
  }, []);

  const buildHeaders = useCallback(
    (includeJsonContentType = false): HeadersInit => ({
      ...(includeJsonContentType ? { 'Content-Type': 'application/json' } : {}),
      ...(lineUserId ? { 'X-Line-User-Id': lineUserId } : {}),
    }),
    [lineUserId]
  );

  // シート一覧（__sheets__）を取得して家族全員へ同期（世代番号で古い応答の上書きを防止・同一一覧は参照維持）
  const loadSheets = useCallback(async () => {
    const reqSeq = ++sheetsRequestSeqRef.current;
    try {
      const response = await fetch(`${apiUrl}/lists/${encodeURIComponent(SHEETS_META_LIST_ID)}`, {
        headers: buildHeaders(),
      });
      if (!response.ok) throw new Error('Failed to fetch sheets.');
      const rawItems: Item[] = await response.json();
      if (reqSeq !== sheetsRequestSeqRef.current) {
        return;
      }
      const nextSheets = normalizeSheets(rawItems);
      setSheets((prev) => (areSheetsEqual(prev, nextSheets) ? prev : nextSheets));
      setHasLoadedSheets(true);
      setSheetsLoadError(false);
    } catch (error) {
      console.error('Error loading sheets:', error);
      if (reqSeq === sheetsRequestSeqRef.current) {
        setSheetsLoadError(true);
      }
    }
  }, [buildHeaders]);

  // 指定シートのアイテム一覧を取得し、シート ID ごとのマップへ安全に格納（レースコンディション防止）
  const loadItems = useCallback(
    async (sheetId: string) => {
      const reqSeq = (itemsRequestSeqRef.current[sheetId] ?? 0) + 1;
      itemsRequestSeqRef.current[sheetId] = reqSeq;
      inFlightSheetLoadSeqRef.current[sheetId] = reqSeq;
      setIsLoadingAnySheet(true);
      try {
        const response = await fetch(`${apiUrl}/lists/${encodeURIComponent(sheetId)}`, {
          headers: buildHeaders(),
        });
        if (!response.ok) throw new Error('Failed to fetch items.');
        const loadedItems: Item[] = await response.json();
        if (itemsRequestSeqRef.current[sheetId] !== reqSeq) {
          return;
        }
        loadedSheetsRef.current[sheetId] = true;
        sheetLoadedAtRef.current[sheetId] = Date.now();
        setLoadedSheetMap((prev) => (prev[sheetId] ? prev : { ...prev, [sheetId]: true }));
        setFailedSheetMap((prev) => {
          if (!prev[sheetId]) return prev;
          const next = { ...prev };
          delete next[sheetId];
          return next;
        });
        setItemsBySheet((prev) => ({
          ...prev,
          [sheetId]: loadedItems,
        }));
      } catch (error) {
        console.error('Error loading items:', error);
        if (itemsRequestSeqRef.current[sheetId] === reqSeq) {
          setFailedSheetMap((prev) => (prev[sheetId] ? prev : { ...prev, [sheetId]: true }));
        }
      } finally {
        if (inFlightSheetLoadSeqRef.current[sheetId] === reqSeq) {
          delete inFlightSheetLoadSeqRef.current[sheetId];
          setIsLoadingAnySheet(Object.keys(inFlightSheetLoadSeqRef.current).length > 0);
        }
      }
    },
    [buildHeaders]
  );

  // 初回のシート一覧取得後、アクティブシートが他端末で削除されていた場合のみデフォルトシートへフォールバック
  useEffect(() => {
    if (!hasLoadedSheets) return;
    if (!sheets.some((s) => s.id === activeSheetId)) {
      setActiveSheetId(DEFAULT_SHEET_ID);
    }
  }, [hasLoadedSheets, sheets, activeSheetId]);

  useEffect(() => {
    if (!hasLoadedSheets) return;
    saveActiveSheetId(activeSheetId);
  }, [hasLoadedSheets, activeSheetId]);

  // 初回ロードおよび 5 秒間隔のリアルタイム同期（バックグラウンド時はポーリング停止・復帰時に即再同期）
  useEffect(() => {
    let intervalId: ReturnType<typeof setInterval> | null = null;

    const syncNow = () => {
      loadSheets();
      if ((pendingMutationsBySheetRef.current[activeSheetId] ?? 0) === 0) {
        loadItems(activeSheetId);
      }
    };

    const stopPolling = () => {
      if (intervalId !== null) {
        clearInterval(intervalId);
        intervalId = null;
      }
    };

    const startPolling = () => {
      stopPolling();
      intervalId = setInterval(syncNow, 5000);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        stopPolling();
      } else {
        syncNow();
        startPolling();
      }
    };

    if (document.visibilityState !== 'hidden') {
      syncNow();
      startPolling();
    }

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      stopPolling();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [activeSheetId, loadSheets, loadItems]);

  // 検索欄フォーカス・入力時に未読込またはキャッシュ期限切れの他シートのみ省エネ取得する
  // sheetsRef を参照することで 5 秒ポーリングによる不要な再実行を防止する
  const loadOtherSheetsIfStale = useCallback(() => {
    const nowMs = Date.now();
    const staleSheets = sheetsRef.current.filter(
      (sheet) =>
        sheet.id !== activeSheetId &&
        isSheetCacheStale(sheetLoadedAtRef.current[sheet.id], nowMs) &&
        (pendingMutationsBySheetRef.current[sheet.id] ?? 0) === 0 &&
        inFlightSheetLoadSeqRef.current[sheet.id] === undefined
    );

    if (staleSheets.length === 0) {
      return;
    }

    void Promise.allSettled(staleSheets.map((sheet) => loadItems(sheet.id)));
  }, [activeSheetId, loadItems]);

  // 取得失敗・未完了シートを手動再試行する（シート一覧・表示中シート含む）
  const retrySearchLoad = useCallback(() => {
    if (!hasLoadedSheets || sheetsLoadError) {
      void loadSheets();
    }
    const targets = sheetsRef.current.filter(
      (sheet) =>
        (!loadedSheetsRef.current[sheet.id] || failedSheetMap[sheet.id]) &&
        (pendingMutationsBySheetRef.current[sheet.id] ?? 0) === 0 &&
        inFlightSheetLoadSeqRef.current[sheet.id] === undefined
    );
    if (targets.length > 0) {
      void Promise.allSettled(targets.map((sheet) => loadItems(sheet.id)));
    }
  }, [hasLoadedSheets, sheetsLoadError, failedSheetMap, loadSheets, loadItems]);

  const searchCoverageStatus = useMemo(
    () =>
      resolveSearchCoverageStatus({
        hasLoadedSheets,
        sheetsLoadError,
        sheets,
        loadedSheetIds: loadedSheetMap,
        failedSheetIds: failedSheetMap,
        isLoadingAnySheet,
      }),
    [hasLoadedSheets, sheetsLoadError, sheets, loadedSheetMap, failedSheetMap, isLoadingAnySheet]
  );

  const activeItems = itemsBySheet[activeSheetId] ?? [];

  const activeSheetIndex = useMemo(() => {
    const idx = sheets.findIndex((s) => s.id === activeSheetId);
    return idx >= 0 ? idx : 0;
  }, [sheets, activeSheetId]);

  const uncheckedCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const [sheetId, list] of Object.entries(itemsBySheet)) {
      counts[sheetId] = list.filter((item) => !item.done).length;
    }
    return counts;
  }, [itemsBySheet]);

  const beginSheetMutation = (sheetId: string) => {
    pendingMutationsBySheetRef.current[sheetId] =
      (pendingMutationsBySheetRef.current[sheetId] ?? 0) + 1;
    // 進行中の古い GET レスポンスが楽観的更新を上書きしないよう世代番号を進める
    itemsRequestSeqRef.current[sheetId] = (itemsRequestSeqRef.current[sheetId] ?? 0) + 1;
  };

  const endSheetMutation = async (sheetId: string) => {
    const next = Math.max(0, (pendingMutationsBySheetRef.current[sheetId] ?? 1) - 1);
    pendingMutationsBySheetRef.current[sheetId] = next;
    // 当該シートの全進行中操作が完了したタイミングで、予約済みの再同期を確実に実行する
    if (next === 0 && resyncNeededBySheetRef.current[sheetId]) {
      resyncNeededBySheetRef.current[sheetId] = false;
      await loadItems(sheetId);
    }
  };

  // 同一アイテムへの PUT / DELETE を発行順に直列化し、順序逆転や削除済み復活を防ぐ
  const enqueueItemMutation = (mutationKey: string, task: () => Promise<void>): Promise<void> => {
    const prev = itemMutationQueueRef.current[mutationKey] ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    const tracked = next.finally(() => {
      if (itemMutationQueueRef.current[mutationKey] === tracked) {
        delete itemMutationQueueRef.current[mutationKey];
      }
    });
    itemMutationQueueRef.current[mutationKey] = tracked;
    return tracked;
  };

  const addItem = async (text: string) => {
    const targetSheetId = activeSheetId;
    const needsInitialSnapshot = !loadedSheetsRef.current[targetSheetId];
    beginSheetMutation(targetSheetId);
    try {
      const response = await fetch(`${apiUrl}/lists/${encodeURIComponent(targetSheetId)}/items`, {
        method: 'POST',
        headers: buildHeaders(true),
        body: JSON.stringify({ text }),
      });
      if (!response.ok) throw new Error('Failed to add item.');
      const created: Item = await response.json();
      setItemsBySheet((prev) => ({
        ...prev,
        [targetSheetId]: upsertItem(prev[targetSheetId], created),
      }));
      // 未読込シートへ追加した場合は不完全なキャッシュを残さないよう全件再同期を予約
      if (needsInitialSnapshot) {
        resyncNeededBySheetRef.current[targetSheetId] = true;
      }
    } catch (error) {
      console.error('Error adding item:', error);
      resyncNeededBySheetRef.current[targetSheetId] = true;
    } finally {
      await endSheetMutation(targetSheetId);
    }
  };

  const deleteItem = async (itemId: string) => {
    const targetSheetId = activeSheetId;
    const mutationKey = `${targetSheetId}:${itemId}`;
    itemMutationSeqRef.current[mutationKey] = (itemMutationSeqRef.current[mutationKey] ?? 0) + 1;

    // UI は即時更新し、ネットワーク削除のみ同一アイテム単位で直列実行する
    beginSheetMutation(targetSheetId);
    setItemsBySheet((prev) => ({
      ...prev,
      [targetSheetId]: applyOptimisticDelete(prev[targetSheetId], itemId),
    }));

    await enqueueItemMutation(mutationKey, async () => {
      try {
        const response = await fetch(
          `${apiUrl}/lists/${encodeURIComponent(targetSheetId)}/items/${encodeURIComponent(itemId)}`,
          {
            method: 'DELETE',
            headers: buildHeaders(),
          }
        );
        if (!response.ok) throw new Error('Failed to delete item.');
      } catch (error) {
        console.error('Error deleting item:', error);
        resyncNeededBySheetRef.current[targetSheetId] = true;
      } finally {
        await endSheetMutation(targetSheetId);
      }
    });
  };

  const toggleDone = async (itemId: string, done: boolean, sheetIdOverride?: string) => {
    const targetSheetId = sheetIdOverride ?? activeSheetId;
    const mutationKey = `${targetSheetId}:${itemId}`;
    const reqSeq = (itemMutationSeqRef.current[mutationKey] ?? 0) + 1;
    itemMutationSeqRef.current[mutationKey] = reqSeq;

    // UI は即時更新し、ネットワーク更新のみ同一アイテム単位で直列実行する
    beginSheetMutation(targetSheetId);
    setItemsBySheet((prev) => ({
      ...prev,
      [targetSheetId]: applyOptimisticToggle(prev[targetSheetId], itemId, done),
    }));

    await enqueueItemMutation(mutationKey, async () => {
      try {
        const response = await fetch(
          `${apiUrl}/lists/${encodeURIComponent(targetSheetId)}/items/${encodeURIComponent(itemId)}`,
          {
            method: 'PUT',
            headers: buildHeaders(true),
            body: JSON.stringify({ done }),
          }
        );
        if (response.status === 404) {
          resyncNeededBySheetRef.current[targetSheetId] = true;
          return;
        }
        if (!response.ok) throw new Error('Failed to update item.');
        const updated: Item = await response.json();
        // 同一アイテムへさらに新しい操作（再トグル・削除）が入っていない場合のみサーバー確定値で同期
        if (itemMutationSeqRef.current[mutationKey] === reqSeq && updated?.itemId) {
          setItemsBySheet((prev) => ({
            ...prev,
            [targetSheetId]: upsertItem(prev[targetSheetId], updated),
          }));
        }
      } catch (error) {
        console.error('Error updating item:', error);
        resyncNeededBySheetRef.current[targetSheetId] = true;
      } finally {
        await endSheetMutation(targetSheetId);
      }
    });
  };

  // 新しい店舗シートを作成して即座に切り替え
  const addSheet = async (name: string) => {
    try {
      const response = await fetch(`${apiUrl}/lists/${encodeURIComponent(SHEETS_META_LIST_ID)}/items`, {
        method: 'POST',
        headers: buildHeaders(true),
        body: JSON.stringify({ text: name }),
      });
      if (!response.ok) throw new Error('Failed to add sheet.');
      const created: Item = await response.json();
      await loadSheets();
      if (created.itemId) {
        loadedSheetsRef.current[created.itemId] = true;
        sheetLoadedAtRef.current[created.itemId] = Date.now();
        setLoadedSheetMap((prev) => ({ ...prev, [created.itemId]: true }));
        setItemsBySheet((prev) => ({ ...prev, [created.itemId]: [] }));
        setActiveSheetId(created.itemId);
      }
    } catch (error) {
      console.error('Error adding sheet:', error);
    }
  };

  // シート名を変更（デフォルトシート含む。削除済み追加シートの場合は 404 を受けて一覧を再同期）
  const renameSheet = async (sheetId: string, name: string) => {
    try {
      const response = await fetch(
        `${apiUrl}/lists/${encodeURIComponent(SHEETS_META_LIST_ID)}/items/${encodeURIComponent(sheetId)}`,
        {
          method: 'PUT',
          headers: buildHeaders(true),
          body: JSON.stringify({ text: name }),
        }
      );
      if (response.status === 404) {
        await loadSheets();
        return;
      }
      if (!response.ok) throw new Error('Failed to rename sheet.');
      await loadSheets();
    } catch (error) {
      console.error('Error renaming sheet:', error);
    }
  };

  // 追加シートとシート内アイテムを削除（デフォルトシートは保護。アイテム削除に失敗した場合はメタデータを残す）
  const deleteSheet = async (sheetId: string) => {
    if (sheetId === DEFAULT_SHEET_ID) return;
    try {
      // 対象シートの残存アイテムを取得して全件削除を確認してからメタデータを削除する
      const sheetItemsResponse = await fetch(`${apiUrl}/lists/${encodeURIComponent(sheetId)}`, {
        headers: buildHeaders(),
      });
      if (!sheetItemsResponse.ok) {
        throw new Error('Failed to fetch items before deleting sheet.');
      }

      const sheetItems: Item[] = await sheetItemsResponse.json();
      const deleteResults = await Promise.allSettled(
        sheetItems.map((item) =>
          fetch(
            `${apiUrl}/lists/${encodeURIComponent(sheetId)}/items/${encodeURIComponent(item.itemId)}`,
            {
              method: 'DELETE',
              headers: buildHeaders(),
            }
          )
        )
      );

      const hasFailedDelete = deleteResults.some(
        (result) => result.status === 'rejected' || !result.value.ok
      );
      if (hasFailedDelete) {
        await loadItems(sheetId);
        throw new Error('Failed to delete all items in the sheet.');
      }

      const response = await fetch(
        `${apiUrl}/lists/${encodeURIComponent(SHEETS_META_LIST_ID)}/items/${encodeURIComponent(sheetId)}`,
        {
          method: 'DELETE',
          headers: buildHeaders(),
        }
      );
      if (!response.ok) throw new Error('Failed to delete sheet.');

      // 進行中の検索用プリフェッチ等が削除済みシートを復活させないよう世代番号を進める
      itemsRequestSeqRef.current[sheetId] = (itemsRequestSeqRef.current[sheetId] ?? 0) + 1;
      delete loadedSheetsRef.current[sheetId];
      delete sheetLoadedAtRef.current[sheetId];
      delete resyncNeededBySheetRef.current[sheetId];
      delete inFlightSheetLoadSeqRef.current[sheetId];
      setIsLoadingAnySheet(Object.keys(inFlightSheetLoadSeqRef.current).length > 0);
      setLoadedSheetMap((prev) => {
        if (!prev[sheetId]) return prev;
        const next = { ...prev };
        delete next[sheetId];
        return next;
      });
      setFailedSheetMap((prev) => {
        if (!prev[sheetId]) return prev;
        const next = { ...prev };
        delete next[sheetId];
        return next;
      });
      setItemsBySheet((prev) => {
        const next = { ...prev };
        delete next[sheetId];
        return next;
      });
      // 現在表示中のシートを削除した場合のみデフォルトシートへ戻す
      setActiveSheetId((prev) => (prev === sheetId ? DEFAULT_SHEET_ID : prev));
      await loadSheets();
    } catch (error) {
      console.error('Error deleting sheet:', error);
    }
  };

  // タッチスワイプによるシート切り替え
  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length !== 1) return;
    const touch = e.touches[0];
    touchStartRef.current = { x: touch.clientX, y: touch.clientY };
    setSwipeOffsetX(0);
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!touchStartRef.current || e.touches.length !== 1 || sheets.length <= 1) return;
    const touch = e.touches[0];
    const deltaX = touch.clientX - touchStartRef.current.x;
    const deltaY = touch.clientY - touchStartRef.current.y;
    // 水平ドラッグが優勢な場合のみ軽い視覚フィードバックを表示
    if (Math.abs(deltaX) > Math.abs(deltaY) * 1.2) {
      const clamped = Math.max(-48, Math.min(48, deltaX * 0.35));
      setSwipeOffsetX(clamped);
    }
  };

  const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!touchStartRef.current || e.changedTouches.length === 0) {
      touchStartRef.current = null;
      setSwipeOffsetX(0);
      return;
    }
    const touch = e.changedTouches[0];
    const deltaX = touch.clientX - touchStartRef.current.x;
    const deltaY = touch.clientY - touchStartRef.current.y;
    touchStartRef.current = null;
    setSwipeOffsetX(0);

    const direction = detectSwipeDirection(deltaX, deltaY);
    if (!direction) return;

    const nextIndex = resolveNextSheetIndex(activeSheetIndex, sheets.length, direction);
    const nextSheet = sheets[nextIndex];
    if (nextSheet && nextSheet.id !== activeSheetId) {
      setActiveSheetId(nextSheet.id);
    }
  };

  const handleTouchCancel = () => {
    touchStartRef.current = null;
    setSwipeOffsetX(0);
  };

  // アプリ内改善提案をバックエンドへ送信し、GitHub Issue を自動作成（LIFF アクセストークンでサーバー側検証）
  const submitFeedback = async (
    payload: FeedbackSubmitPayload
  ): Promise<FeedbackSubmitResult> => {
    let accessToken: string | null = null;
    try {
      if (liff.isLoggedIn()) {
        accessToken = liff.getAccessToken();
      }
    } catch {
      // LIFF 未初期化（通常ブラウザ等）の場合はトークンなしで送信し、サーバーから 401 を返す
      accessToken = null;
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    };

    const response = await fetch(`${apiUrl}/feedback`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });

    let data: { issueNumber?: number | null; message?: string } = {};
    try {
      data = await response.json();
    } catch {
      // JSON パース失敗時はデフォルトメッセージでフォールバック
    }

    if (!response.ok) {
      throw new Error(resolveFeedbackErrorMessage(response.status, data.message));
    }

    return {
      issueNumber: typeof data.issueNumber === 'number' ? data.issueNumber : null,
      message: data.message || '改善提案を送信しました！ありがとうございます。',
    };
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 py-8 px-4 sm:px-6 lg:px-8 font-sans text-slate-800">
      <div className="max-w-md mx-auto bg-white/80 backdrop-blur-xl rounded-2xl shadow-xl overflow-hidden border border-white/50">
        <div className="px-6 py-7 sm:p-10">
          <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 mb-2">
            <div aria-hidden="true" />
            <h1 className="text-2xl sm:text-3xl font-extrabold text-center text-slate-900 tracking-tight whitespace-nowrap">
              買い物リスト
            </h1>
            <button
              type="button"
              onClick={() => setIsFeedbackOpen(true)}
              aria-label="改善提案を送る"
              className="justify-self-end inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200/80 rounded-full transition-colors whitespace-nowrap cursor-pointer"
            >
              <span aria-hidden="true">💡</span>
              <span>要望</span>
            </button>
          </div>
          <p className="text-center text-slate-500 text-sm mb-5 break-all min-h-[1.25rem]">
            {liffError && <span className="text-red-500">{liffError}</span>}
          </p>

          <SheetTabs
            sheets={sheets}
            activeSheetId={activeSheetId}
            uncheckedCounts={uncheckedCounts}
            onSelectSheet={setActiveSheetId}
            onAddSheet={addSheet}
            onRenameSheet={renameSheet}
            onDeleteSheet={deleteSheet}
          />

          {/* スワイプ対応のシート本体 */}
          <div
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
            onTouchCancel={handleTouchCancel}
            style={{
              transform: swipeOffsetX !== 0 ? `translateX(${swipeOffsetX}px)` : undefined,
            }}
            className="space-y-6 transition-transform duration-150 ease-out"
          >
            <AddItemForm
              onAddItem={addItem}
              sheets={sheets}
              itemsBySheet={itemsBySheet}
              activeSheetId={activeSheetId}
              searchCoverageStatus={searchCoverageStatus}
              onSearchActivate={loadOtherSheetsIfStale}
              onRetrySearchLoad={retrySearchLoad}
              onSelectSheet={setActiveSheetId}
              onRestoreItem={(sheetId, itemId) => {
                void toggleDone(itemId, false, sheetId);
              }}
            />

            <div className="mt-6 min-h-[10rem]">
              {activeItems.length === 0 ? (
                <p className="text-center text-slate-400 text-sm py-8">
                  このシートに買うものはありません
                </p>
              ) : (
                <ShoppingList
                  items={activeItems}
                  onToggleDone={toggleDone}
                  onDeleteItem={deleteItem}
                />
              )}
            </div>
          </div>

          {/* ページインジケーター（シートが複数枚ある場合のみ表示） */}
          {sheets.length > 1 && (
            <div className="mt-6 flex items-center justify-center gap-2" aria-label="シート位置">
              {sheets.map((sheet, index) => (
                <button
                  key={sheet.id}
                  type="button"
                  onClick={() => setActiveSheetId(sheet.id)}
                  aria-label={`${sheet.name}へ移動`}
                  className={`h-2 rounded-full transition-all duration-200 cursor-pointer ${
                    index === activeSheetIndex
                      ? 'w-6 bg-indigo-600'
                      : 'w-2 bg-slate-300 hover:bg-slate-400'
                  }`}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      <FeedbackModal
        isOpen={isFeedbackOpen}
        isLineLoggedIn={Boolean(lineUserId)}
        onSubmit={submitFeedback}
        onClose={() => setIsFeedbackOpen(false)}
      />
    </div>
  );
};

export default App;
