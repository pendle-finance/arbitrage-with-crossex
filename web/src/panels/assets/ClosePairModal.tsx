import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useAssetView } from '../../api/queries';
import type { AssetGroup, CrossexPosition } from '../../api/types';
import { Modal } from '../../components/Modal';
import { PairPicker, type PairPickerRow } from '../../components/PairPicker';
import { ResultBox } from '../../components/ResultBox';
import { useNow } from '../../lib/useNow';
import { CloseBorosForm } from '../../trade/CloseBorosForm';
import { FieldLabel } from '../../trade/SymbolCombobox';
import { ClosePairForm } from '../PerpOnlyBox';
import { useTrackedAddressOptional } from '../trackedAddress';
import { RollOverModal } from './AssetCard';
import {
  pairBorosCloseLegs,
  pairCanRoll,
  pairPerpCloseLegs,
  perpBookedSince,
  perpLegsOpenedSec,
  perpOnlyCloseLegs,
  type PairEstimate,
  type PerpBookedBefore,
  type PerpCloseLeg,
  type PerpOnlyPair,
} from './assetModel';
import {
  openPairKey,
  openPairOf,
  pairPickerRowOf,
  perpOnlyKey,
  perpOnlyPickerRowOf,
  useOpenPairs,
  type PairEntry,
  type PerpOnlyEntry,
} from './pairs';

const borosLegsOf = (e: PairEntry) =>
  pairBorosCloseLegs(e.pair, e.group).map((l) => ({
    ...l,
    spreadVenues: e.group.borosOpen.find((b) => b.marketId === l.marketId)?.spreadVenues ?? null,
  }));

const borosSizeOf = (e: PairEntry) => ({ qty: e.pair.size, coin: e.group.base });

const perpSizeOf = (e: PairEntry) => {
  const legs = pairPerpCloseLegs(e.pair);
  return legs.length > 0 ? { qty: Math.min(...legs.map((l) => l.qty)), coin: e.group.base } : null;
};

function useEntryChoice<E>(
  ownKey: string,
  ownOf: (live: E | undefined) => E,
  { entries, loading }: { entries: readonly E[]; loading: boolean },
  keyOf: (e: E) => string,
  rowOf: (e: E, nowSec: number) => PairPickerRow,
  keep: (e: E) => boolean,
  { follow, locked = false }: { follow: boolean; locked?: boolean },
): { picked: E; picker: ReactNode; gone: boolean } {
  const { t } = useTranslation();
  const seen = useRef(new Map<string, E>());
  const liveOf = (key: string): E | undefined => {
    const live = follow ? entries.find((e) => keyOf(e) === key) : undefined;
    if (live) seen.current.set(key, live);
    return live ?? seen.current.get(key);
  };
  const own = ownOf(liveOf(ownKey));
  const [chosen, setChosen] = useState<E | null>(null);
  const picked = chosen ? (liveOf(keyOf(chosen)) ?? chosen) : own;
  const pickedKey = keyOf(picked);
  const gone = follow && !loading && seen.current.has(pickedKey) && !entries.some((e) => keyOf(e) === pickedKey);
  const nowSec = Math.floor(useNow(60_000) / 1000);
  const live = entries.filter((e) => keyOf(e) !== ownKey && keyOf(e) !== pickedKey && keep(e));
  const list = chosen === null ? [own, ...live] : [own, picked, ...live];
  const picker = (
    <div className="flex flex-col gap-1.5">
      <FieldLabel>{t('accounts.deleverTab.pair')}</FieldLabel>
      <PairPicker
        rows={list.map((e) => rowOf(e, nowSec))}
        value={pickedKey}
        onChange={(key) => setChosen(key === ownKey ? null : (list.find((e) => keyOf(e) === key) ?? chosen))}
        disabled={locked}
        label={t('accounts.deleverTab.pair')}
        searchLabel={t('accounts.deleverTab.search')}
        columns={{ pair: t('accounts.deleverTab.pair'), size: t('accounts.deleverTab.size'), im: t('accounts.deleverTab.initialMargin') }}
        emptyText={t('accounts.deleverTab.noPairsMatch')}
      />
    </div>
  );
  return { picked, picker, gone };
}

function usePairChoice(
  pair: PairEstimate,
  group: AssetGroup,
  keep: (e: PairEntry) => boolean,
  opts: { follow: boolean; locked?: boolean },
): { picked: PairEntry; picker: ReactNode; gone: boolean } {
  return useEntryChoice<PairEntry>(
    openPairKey(group.base, pair),
    (live) => (live ? { ...live, group } : { open: openPairOf(group.base, pair), pair, group }),
    useOpenPairs(),
    (e) => e.open.key,
    (e, nowSec) => pairPickerRowOf(e.open, nowSec),
    keep,
    opts,
  );
}

function useBookedBefore(legs: PerpCloseLeg[], group: AssetGroup, borosOpenedSec: number | null): PerpBookedBefore | 'pending' | null {
  const sinceSec = perpLegsOpenedSec(legs, group, borosOpenedSec);
  const address = useTrackedAddressOptional()?.address ?? null;
  const view = useAssetView(sinceSec !== null ? address : null, sinceSec ?? undefined);
  if (sinceSec === null || address === null) return null;
  if (view.data) return perpBookedSince(legs, sinceSec, view.data.assets.find((g) => g.base === group.base) ?? { perpClosed: [] });
  return view.isError ? null : 'pending';
}

export function ClosePairModal({
  kind,
  pair,
  group,
  livePositions,
  onClose,
}: {
  kind: 'perps' | 'boros';
  pair: PairEstimate;
  group: AssetGroup;
  livePositions: Map<string, CrossexPosition>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [sent, setSent] = useState(false);
  const { picked, picker, gone } = usePairChoice(
    pair,
    group,
    (e) =>
      kind === 'perps'
        ? e.pair.unit === 'base' && pairPerpCloseLegs(e.pair).length > 0
        : pairBorosCloseLegs(e.pair, e.group).length > 0,
    { follow: true, locked: sent },
  );
  const onSent = () => setSent(true);
  const perpLegs = kind === 'perps' ? pairPerpCloseLegs(picked.pair) : [];
  const bookedBefore = useBookedBefore(perpLegs, picked.group, kind === 'perps' ? picked.pair.borosOpenedSec : null);
  const borosLegs = kind === 'boros' ? borosLegsOf(picked) : [];
  const title =
    kind === 'perps'
      ? t('assetCard.actions.closePerps')
      : borosLegs.length === 1
        ? t('assetCard.borosOnly.closeLeg')
        : t('assetCard.borosOnly.closeLegs');

  return (
    <Modal title={title} onClose={onClose} widthClass="w-[620px]">
      <div className="flex flex-col gap-4">
        {picker}
        {gone && <ResultBox tone="done" title={t('assetCard.row.closed')} />}
        {kind === 'perps' ? (
          <ClosePairForm
            key={picked.open.key}
            base={picked.group.base}
            legs={perpLegs}
            livePositions={livePositions}
            allowTwap
            borosUnhedged={borosSizeOf(picked)}
            bookedBefore={bookedBefore}
            closed={gone}
            onSent={onSent}
          />
        ) : (
          <CloseBorosForm
            key={picked.open.key}
            legs={borosLegs}
            perpsUnhedged={perpSizeOf(picked)}
            underPicker
            closed={gone}
            onDone={onClose}
            onSent={onSent}
          />
        )}
      </div>
    </Modal>
  );
}

export function ClosePerpOnlyModal({
  pair,
  group,
  livePositions,
  onClose,
}: {
  pair: PerpOnlyPair;
  group: AssetGroup;
  livePositions: Map<string, CrossexPosition>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [sent, setSent] = useState(false);
  const { perpOnly, loading } = useOpenPairs();
  const { picked, picker, gone } = useEntryChoice<PerpOnlyEntry>(
    perpOnlyKey(group.base, pair),
    (live) => (live ? { ...live, group } : { key: perpOnlyKey(group.base, pair), pair, group }),
    { entries: perpOnly, loading },
    (e) => e.key,
    perpOnlyPickerRowOf,
    () => true,
    { follow: true, locked: sent },
  );
  const legs = perpOnlyCloseLegs(picked.pair);
  const bookedBefore = useBookedBefore(legs, picked.group, null);
  return (
    <Modal title={t('assetCard.actions.closePerps')} onClose={onClose} widthClass="w-[620px]">
      <div className="flex flex-col gap-4">
        {picker}
        {gone && <ResultBox tone="done" title={t('assetCard.row.closed')} />}
        <ClosePairForm
          key={picked.key}
          base={picked.group.base}
          legs={legs}
          livePositions={livePositions}
          allowTwap
          bookedBefore={bookedBefore}
          closed={gone}
          onSent={() => setSent(true)}
        />
      </div>
    </Modal>
  );
}

export function RollPairModal({
  pair,
  group,
  nowSec,
  onClose,
}: {
  pair: PairEstimate;
  group: AssetGroup;
  nowSec: number;
  onClose: () => void;
}) {
  const [rolling, setRolling] = useState(false);
  const { picked, picker } = usePairChoice(
    pair,
    group,
    (e) => pairCanRoll(e.pair, nowSec) && pairBorosCloseLegs(e.pair, e.group).length > 0,
    { follow: !rolling, locked: rolling },
  );
  return (
    <RollOverModal
      key={picked.open.key}
      pair={picked.pair}
      base={picked.group.base}
      nowSec={nowSec}
      picker={picker}
      onSending={() => setRolling(true)}
      onClose={onClose}
    />
  );
}
