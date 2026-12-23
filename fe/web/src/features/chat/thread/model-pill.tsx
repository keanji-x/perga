import { VisuallyHidden } from '../../../ui/visually-hidden/public.tsx';
import { HStack } from '../../../ui/layout/public.tsx';
import { Button } from '../../../ui/button/public.tsx';
// Codex-style drill-down model & reasoning-effort picker for the composer footer and new-track page.
// Presentational: every value is a prop; queries and writes live in `app/router`.
// Level 1 shows the active model entry (`>`) above an instant-apply reasoning-effort slider.
// Level 2 drills into a compact master-detail provider rail + model list with global cross-provider search.
// Every selection applies immediately on click/slide — zero Save/Cancel form chrome.

import { DropdownMenu } from '../../../ui/menu/public.tsx';
import { Popover } from '../../../ui/popover/public.tsx';
import { EllipsizedText, SupportingText } from '../../../ui/typography/public.tsx';

import { useEffect, useRef, type KeyboardEvent, type ReactNode, type RefObject } from 'react';

import { unavailableCreationNote } from '../../../../../core/domain/agent-providers.ts';
import type { ModelSelection } from '../../../../../core/domain/conversation.ts';
import type { AgentProvider } from '../../../../../core/domain/presentation-types.ts';
import { providerAccount, providerPresentation } from '../../../../../core/domain/provider-presentation.ts';
import { Icon } from '../../../ui/icon/public.tsx';
import { useState } from '../../../ui/state/public.ts';
import { useVisibleViewport } from '../../../ui/viewport/public.ts';
import {
  catalogReason,
  defaultModelSearchScore,
  defaultNameOf,
  effortsFor,
  FOLLOW_DEFAULT_LABEL,
  modelRouteHint,
  modelSearchScore,
  providerLabel,
  providerSearchScore,
  resolveActiveModelLabel,
  routedModelLabel,
  visibleModelGroups,
  type CatalogEntry,
  type ModelGroup,
} from './model-selection.ts';
import styles from './model-pill.module.css';
import { PERMISSION_NOTE, PermissionModePill, useEscapeFocus } from './setting-pill.tsx';

export { PermissionModePill };

type PickerView = 'overview' | 'models';

/** Optimistic in-popover model/effort selection while server-backed props still equal the pre-write snapshot. */
export function useOptimisticModelSelection<Provider extends string>(
  open: boolean,
  provider: Provider,
  selection: ModelSelection,
) {
  const [pending, setPending] = useState<Readonly<{
    provider: Provider;
    selection: ModelSelection;
    baseProvider: Provider;
    baseSelection: ModelSelection;
  }> | null>(null);
  const propsUnchangedSinceWrite = pending !== null
    && pending.baseProvider === provider
    && pending.baseSelection.model === selection.model
    && pending.baseSelection.reasoning_effort === selection.reasoning_effort;
  const effectivePending = open && propsUnchangedSinceWrite ? pending : null;

  useEffect(() => {
    if (pending !== null && (!open || !propsUnchangedSinceWrite)) {
      setPending(null);
    }
  }, [open, pending, propsUnchangedSinceWrite]);

  return {
    activeProvider: effectivePending?.provider ?? provider,
    activeSelection: effectivePending?.selection ?? selection,
    hasPending: effectivePending !== null,
    setOptimistic: (nextProvider: Provider, nextSelection: ModelSelection) => {
      setPending({ provider: nextProvider, selection: nextSelection, baseProvider: provider, baseSelection: selection });
    },
    clearOptimistic: () => setPending(null),
  };
}

export function ModelPill<Provider extends string = AgentProvider>({
  groups, provider, selection, onChange, isDisabled = false, placement = 'above', triggerId, effortControl = 'separate', appliesNextTurn = false,
}: Readonly<{
  /** What can be chosen, one group per provider, in menu order. A conversation passes only its own provider's. */
  groups: readonly ModelGroup<Provider>[];
  /** The provider `selection` belongs to. */
  provider: Provider;
  /** What this conversation has chosen. `null` in both fields is "follow the default". */
  selection: ModelSelection;
  /** A pick in another group also hands back that group's provider. */
  onChange: (next: ModelSelection, provider: Provider) => void;
  isDisabled?: boolean;
  placement?: 'above' | 'below';
  triggerId?: string;
  /** Compact mobile hint (`'in-menu'` uses the secondary pill trigger without chevron). */
  effortControl?: 'separate' | 'in-menu';
  appliesNextTurn?: boolean;
}>) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<PickerView>('overview');
  const [searchQuery, setSearchQuery] = useState('');
  const [viewedProvider, setViewedProvider] = useState<Provider>(provider);
  const hostRef = useRef<HTMLSpanElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const backButtonRef = useRef<HTMLButtonElement | null>(null);
  const summaryButtonRef = useRef<HTMLButtonElement | null>(null);
  const sliderFocusRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusRef = useRef<'open-models' | 'open-panel' | 'models' | 'overview-model' | 'overview-slider' | 'panel' | null>(null);
  const { onEscape, onOpenChange, closeAndRestoreFocus } = useEscapeFocus(open, setOpen, hostRef);
  const { activeProvider, activeSelection, hasPending, setOptimistic, clearOptimistic } =
    useOptimisticModelSelection(open, provider, selection);

  const isCompactTrigger = effortControl === 'in-menu';
  const visibleViewport = useVisibleViewport(open && isCompactTrigger);
  const shown = visibleModelGroups(groups, activeProvider);
  const hasMultipleProviders = shown.length > 1;
  const grouped = providerAccount(activeProvider).account !== null || hasMultipleProviders || shown.some((group) => group.selectionProblem !== undefined);
  const activeGroup = groups.find((group) => group.provider === activeProvider);
  const catalog = activeGroup?.catalog ?? null;
  const unreachable = shown.length > 0
    && shown.every((group) => group.catalog !== null && group.catalog.source === 'unavailable');
  const defaultName = defaultNameOf(catalog);
  const named = resolveActiveModelLabel(activeGroup, activeSelection);

  const { efforts, effortDefault } = effortsFor(activeGroup, activeSelection.model);
  const activeReason = activeGroup ? catalogReason(activeGroup) : { reason: null, refused: false, blocked: null };
  const activeUnavailable = activeGroup === undefined
    || activeReason.blocked !== null
    || activeGroup.availability?.status === 'unavailable'
    || activeGroup.catalog?.source === 'unavailable';
  const advertisedDefault = effortDefault !== null
    && efforts.some((entry) => entry.reasoning_effort === effortDefault)
    ? effortDefault
    : null;
  const unavailableEffort = activeSelection.reasoning_effort !== null
    && !efforts.some((entry) => entry.reasoning_effort === activeSelection.reasoning_effort)
    ? activeSelection.reasoning_effort
    : null;
  const hasEffortControl = (efforts.length > 0 && !activeUnavailable)
    || (unavailableEffort !== null && activeReason.blocked === null);

  const activeEffortLabel = activeSelection.reasoning_effort ?? advertisedDefault;
  const activeProviderName = providerLabel(activeGroup, activeProvider);
  const baseLabel = grouped && !named.toLowerCase().startsWith(activeProviderName.toLowerCase())
    ? `${activeProviderName} ${named}`
    : named;
  const label = hasEffortControl && activeEffortLabel !== null
    ? `${baseLabel} · ${activeEffortLabel}`
    : baseLabel;

  const spokenLabel = activeSelection.model === null && defaultName !== null
    ? `Model: ${label} (${catalog?.default_source === 'host' ? 'Host default' : "this installation's default"})`
    : `Model: ${label}`;

  const triggerDisabled = isDisabled
    || (unreachable && !shown.some((group) => group.selectionProblem === null || group.acceptsUnavailableBlankTrack === true));

  const effectiveView: PickerView = hasEffortControl ? view : 'models';

  useEffect(() => {
    if (!open) return;
    const target = pendingFocusRef.current;
    if (target === null) return;
    pendingFocusRef.current = null;
    const applyFocus = () => {
      if (target === 'models' || target === 'open-models') {
        const next = (!isCompactTrigger ? searchInputRef.current : null)
          ?? backButtonRef.current
          ?? panelRef.current;
        next?.focus();
      } else if (target === 'overview-model') {
        summaryButtonRef.current?.focus();
      } else if (target === 'overview-slider') {
        (sliderFocusRef.current ?? summaryButtonRef.current)?.focus();
      } else {
        panelRef.current?.focus();
      }
    };
    applyFocus();
    if (target === 'open-panel' || target === 'open-models') {
      const frame = requestAnimationFrame(() => {
        const active = document.activeElement;
        const panel = panelRef.current;
        const shouldCorrect = target === 'open-panel'
          ? active === searchInputRef.current || active === null || active === document.body || (panel !== null && !panel.contains(active))
          : active === null || active === document.body || active === panel || (panel !== null && !panel.contains(active));
        if (shouldCorrect) applyFocus();
      });
      return () => cancelAnimationFrame(frame);
    }
    return undefined;
  }, [open, effectiveView, isCompactTrigger]);

  const handleOpenChange = (nextOpen: boolean) => {
    setSearchQuery('');
    pendingFocusRef.current = null;
    clearOptimistic();
    if (nextOpen) {
      setViewedProvider(provider);
      const nextView: PickerView = hasEffortControl ? 'overview' : 'models';
      setView(nextView);
      if (nextView === 'models') {
        pendingFocusRef.current = isCompactTrigger ? 'open-panel' : 'open-models';
      }
    }
    onOpenChange(nextOpen);
  };

  const pickModel = (targetProvider: Provider, model: string | null, viaKeyboard = false) => {
    const targetGroup = shown.find((group) => group.provider === targetProvider);
    const targetReason = targetGroup ? catalogReason(targetGroup) : { reason: null, refused: false, blocked: null };
    const targetUnavailable = targetGroup === undefined
      || targetReason.blocked !== null
      || targetGroup.availability?.status === 'unavailable'
      || targetGroup.catalog?.source === 'unavailable';
    const targetHasEfforts = !targetUnavailable && effortsFor(targetGroup, model).efforts.length > 0;

    if (targetProvider !== activeProvider || model !== activeSelection.model) {
      const nextSelection: ModelSelection = { model, reasoning_effort: null };
      if (targetHasEfforts) setOptimistic(targetProvider, nextSelection);
      else clearOptimistic();
      onChange(nextSelection, targetProvider);
    } else if (targetGroup?.newTrackDefault !== undefined) {
      // Clicking the inherited model explicitly keeps this draft on it, including its chosen effort.
      onChange(activeSelection, targetProvider);
    }

    setSearchQuery('');
    if (targetHasEfforts) {
      setViewedProvider(targetProvider);
      pendingFocusRef.current = viaKeyboard ? 'overview-slider' : 'panel';
      setView('overview');
    } else if (viaKeyboard && targetGroup?.newTrackDefault) {
      closeAndRestoreFocus(panelRef.current);
    } else {
      setOpen(false);
    }
  };

  const pickEffort = (nextEffort: string | null) => {
    if (nextEffort === activeSelection.reasoning_effort) return;
    if (nextEffort === null && efforts.length === 0) pendingFocusRef.current = 'models';
    const nextSelection: ModelSelection = { model: activeSelection.model, reasoning_effort: nextEffort };
    if (hasPending) setOptimistic(activeProvider, nextSelection);
    onChange(nextSelection, activeProvider);
  };

  const compactMaxBlockSize = isCompactTrigger
    ? `${Math.max(200, Math.min(400, Math.round(visibleViewport.height - 96)))}px`
    : undefined;

  const popoverWidth = effectiveView === 'overview'
    ? 'min(17.5rem, calc(100vw - 1.5rem))'
    : hasMultipleProviders
      ? 'min(26.5rem, calc(100vw - 1.5rem))'
      : 'min(21rem, calc(100vw - 1.5rem))';

  const popoverContent = shown.length === 0 ? null : (
    <div
      ref={panelRef}
      tabIndex={-1}
      className={styles.pickerPanel}
      style={compactMaxBlockSize === undefined ? undefined : { maxBlockSize: compactMaxBlockSize }}
      role="presentation"
      /* Stop React synthetic events from bubbling into a host ChatComposer, whose click handler yanks focus back to the message editor. */
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      {effectiveView === 'overview' ? (
        <OverviewPane
          modelLabel={named}
          providerName={grouped ? activeProviderName : null}
          efforts={efforts}
          advertisedDefault={advertisedDefault}
          selectedEffort={activeSelection.reasoning_effort}
          unavailableEffort={unavailableEffort}
          isDisabled={isDisabled || activeReason.blocked !== null}
          summaryButtonRef={summaryButtonRef}
          sliderFocusRef={sliderFocusRef}
          onOpenModels={() => {
            setViewedProvider(activeProvider);
            setSearchQuery('');
            pendingFocusRef.current = 'models';
            setView('models');
          }}
          onChangeEffort={pickEffort}
        />
      ) : (
        <ModelPickerBody
          groups={shown}
          activeProvider={activeProvider}
          selection={activeSelection}
          searchQuery={searchQuery}
          onSearchQueryChange={setSearchQuery}
          viewedProvider={viewedProvider}
          onViewedProviderChange={setViewedProvider}
          onPick={pickModel}
          showBack={hasEffortControl}
          onBack={() => {
            setSearchQuery('');
            pendingFocusRef.current = 'overview-model';
            setView('overview');
          }}
          searchInputRef={searchInputRef}
          backButtonRef={backButtonRef}
        />
      )}

      {appliesNextTurn && (
        <div className={styles.pickerNoteFooter}>
          <div className={styles.settingNote} role="note">
            <SupportingText>{PERMISSION_NOTE}</SupportingText>
          </div>
        </div>
      )}
    </div>
  );

  return (
    <HStack gap={1} align="center" wrap="wrap" className={styles.group}>
      <span ref={hostRef} className={styles.host} onKeyDownCapture={event => {
        // A portalled row menu owns the first Escape.
        if (event.target instanceof Element && event.target.closest('[role="menu"]')) return;
        onEscape(event);
      }}>
        <Popover
          placement={placement}
          alignment="start"
          width={popoverWidth}
          label="Select model and reasoning effort"
          hasCloseButton={false}
          isOpen={open && !triggerDisabled}
          onOpenChange={(next) => { handleOpenChange(next && !triggerDisabled); }}
          isEnabled={!triggerDisabled}
          content={popoverContent}
        >
          <Button
            id={triggerId}
            label={spokenLabel}
            variant={isCompactTrigger ? 'secondary' : 'ghost'}
            size="sm"
            isDisabled={triggerDisabled}
            data-nc-compact={isCompactTrigger ? 'true' : undefined}
            className={styles.trigger}
          >
            <span className={styles.triggerInner}>
              <EllipsizedText key={label} tooltip={!open}>
                {label}
              </EllipsizedText>
              {!isCompactTrigger && !triggerDisabled && (
                <Icon
                  name="chevron-down"
                  size="xs"
                  className={styles.triggerChevron}
                />
              )}
            </span>
          </Button>
        </Popover>
      </span>
    </HStack>
  );
}

/** Compact 2-row overview: Model · Effort > on top, pure tick slider right underneath. */
function OverviewPane({
  modelLabel, providerName, efforts, advertisedDefault, selectedEffort, unavailableEffort, isDisabled, summaryButtonRef, sliderFocusRef, onOpenModels, onChangeEffort,
}: Readonly<{
  modelLabel: string;
  providerName: string | null;
  efforts: CatalogEntry['supported_reasoning_efforts'];
  advertisedDefault: string | null;
  selectedEffort: string | null;
  unavailableEffort: string | null;
  isDisabled: boolean;
  summaryButtonRef: RefObject<HTMLButtonElement | null>;
  sliderFocusRef: RefObject<HTMLDivElement | null>;
  onOpenModels: () => void;
  onChangeEffort: (effort: string | null) => void;
}>) {
  const [dragRatio, setDragRatio] = useState<number | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);

  // Never inject a synthetic "Default" tick onto the slider: every tick corresponds 1:1 to a real
  // server-advertised effort level. When the current selection is unset (`null`) and the model does
  // not declare which level is its default, the slider renders neutrally until the user picks one.
  const stops: readonly { value: string; label: string }[] = efforts.map((entry) => ({
    value: entry.reasoning_effort,
    label: entry.reasoning_effort,
  }));

  const effectiveValue = unavailableEffort !== null
    ? null
    : selectedEffort ?? advertisedDefault;
  const committedIndex = effectiveValue === null
    ? -1
    : stops.findIndex((stop) => stop.value === effectiveValue);
  const hasCommittedStop = committedIndex >= 0;
  const maxIndex = Math.max(0, stops.length - 1);
  const isDragging = dragRatio !== null;
  const activeIndex = isDragging && maxIndex > 0
    ? Math.round(dragRatio * maxIndex)
    : committedIndex;
  const showThumb = isDragging || hasCommittedStop;
  const ratio = isDragging
    ? dragRatio
    : (hasCommittedStop && maxIndex > 0 ? committedIndex / maxIndex : 0);
  // Inset stop centers by half the 6px rail height (3px) so end ticks sit concentrically inside the rounded caps.
  const railPosition = (r: number) => `calc(3px + (100% - 6px) * ${r})`;
  const railFillWidth = showThumb ? `calc(6px + (100% - 6px) * ${ratio})` : '0px';

  const previewStop = activeIndex >= 0 ? stops.at(activeIndex) : undefined;
  const valueText = isDragging
    ? (previewStop?.label ?? FOLLOW_DEFAULT_LABEL)
    : unavailableEffort !== null
      ? `${unavailableEffort} (Unavailable)`
      : selectedEffort !== null
        ? selectedEffort
        : advertisedDefault !== null
          ? `${FOLLOW_DEFAULT_LABEL} (${advertisedDefault})`
          : FOLLOW_DEFAULT_LABEL;

  const readoutText = isDragging
    ? (previewStop?.label ?? FOLLOW_DEFAULT_LABEL)
    : unavailableEffort !== null
      ? unavailableEffort
      : (selectedEffort ?? advertisedDefault ?? FOLLOW_DEFAULT_LABEL);

  const ratioFromClientX = (clientX: number): number => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 6) return 0;
    return Math.min(1, Math.max(0, (clientX - (rect.left + 3)) / (rect.width - 6)));
  };

  const handleSliderKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isDisabled || stops.length < 2) return;
    if (event.key === 'Backspace' || event.key === 'Delete') {
      if (selectedEffort !== null) {
        event.preventDefault();
        onChangeEffort(null);
      }
      return;
    }
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
      nextIndex = hasCommittedStop ? Math.min(maxIndex, committedIndex + 1) : 0;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
      nextIndex = hasCommittedStop ? Math.max(0, committedIndex - 1) : 0;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = maxIndex;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextStop = stops.at(nextIndex);
    if (nextStop) onChangeEffort(nextStop.value);
  };

  return (
    <div className={styles.overviewPane}>
      <button
        ref={summaryButtonRef}
        type="button"
        className={styles.modelSummaryRow}
        aria-label={`Change model: ${providerName ? `${providerName} ${modelLabel}` : modelLabel}`}
        onClick={onOpenModels}
      >
        <span className={styles.modelSummaryMeta}>
          {providerName && <span className={styles.modelSummaryCaption}>{providerName}</span>}
          <span className={styles.modelSummaryLine}>
            <span className={styles.modelSummaryName}>{modelLabel}</span>
            <span className={styles.modelSummaryDot} aria-hidden="true">·</span>
            <span
              className={unavailableEffort !== null && !isDragging
                ? styles.effortReadoutWarning
                : styles.effortReadoutInline}
            >
              {readoutText}
            </span>
          </span>
        </span>
        <span className={styles.modelSummaryChevron} aria-hidden="true">
          <Icon name="chevron-right" size="sm" />
        </span>
      </button>

      {stops.length >= 2 ? (
        <div className={styles.sliderRow}>
          <div
            ref={(node) => {
              trackRef.current = node;
              sliderFocusRef.current = node;
            }}
            role="slider"
            tabIndex={isDisabled ? -1 : 0}
            aria-label="Reasoning effort"
            aria-valuemin={0}
            aria-valuemax={maxIndex}
            aria-valuenow={hasCommittedStop || isDragging ? activeIndex : 0}
            aria-valuetext={valueText}
            aria-disabled={isDisabled || undefined}
            data-nc-dragging={isDragging ? 'true' : 'false'}
            data-nc-has-thumb={showThumb ? 'true' : 'false'}
            className={styles.sliderTrackShell}
            onKeyDown={handleSliderKeyDown}
            onPointerDown={(event) => {
              if (isDisabled || event.button !== 0 || activePointerIdRef.current !== null) return;
              event.preventDefault();
              activePointerIdRef.current = event.pointerId;
              event.currentTarget.setPointerCapture?.(event.pointerId);
              setDragRatio(ratioFromClientX(event.clientX));
            }}
            onPointerMove={(event) => {
              if (activePointerIdRef.current !== event.pointerId || isDisabled) return;
              setDragRatio(ratioFromClientX(event.clientX));
            }}
            onPointerUp={(event) => {
              if (activePointerIdRef.current !== event.pointerId) return;
              const finalRatio = ratioFromClientX(event.clientX);
              const snappedIndex = maxIndex > 0 ? Math.round(finalRatio * maxIndex) : 0;
              activePointerIdRef.current = null;
              if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
                event.currentTarget.releasePointerCapture(event.pointerId);
              }
              setDragRatio(null);
              const nextStop = stops.at(snappedIndex);
              if (nextStop) onChangeEffort(nextStop.value);
            }}
            onPointerCancel={(event) => {
              if (activePointerIdRef.current !== event.pointerId) return;
              activePointerIdRef.current = null;
              setDragRatio(null);
            }}
          >
            <div className={styles.sliderTrackRail} aria-hidden="true">
              <div className={styles.sliderTrackFill} style={{ width: railFillWidth }} />
              {stops.map((stop, index) => {
                const tickRatio = maxIndex > 0 ? index / maxIndex : 0;
                const isFilled = showThumb && tickRatio <= ratio + 0.005;
                return (
                  <span
                    key={stop.value}
                    className={styles.sliderTick}
                    data-nc-filled={isFilled ? 'true' : 'false'}
                    style={{ left: railPosition(tickRatio) }}
                  />
                );
              })}
            </div>
            {showThumb && (
              <span
                className={styles.sliderThumb}
                style={{ left: railPosition(ratio) }}
                aria-hidden="true"
              />
            )}
          </div>
        </div>
      ) : stops.length === 1 ? (
        <div className={styles.singleEffortRow} role="radiogroup" aria-label="Reasoning effort">
          <button
            type="button"
            role="radio"
            aria-checked={selectedEffort === null}
            disabled={isDisabled}
            className={styles.singleEffortOption}
            onClick={() => onChangeEffort(null)}
          >
            {FOLLOW_DEFAULT_LABEL}
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={selectedEffort === stops[0].value}
            disabled={isDisabled}
            className={styles.singleEffortOption}
            onClick={() => onChangeEffort(stops[0].value)}
          >
            {stops[0].label}
          </button>
        </div>
      ) : unavailableEffort !== null && !isDisabled ? (
        <div className={styles.sliderRow}>
          <button
            type="button"
            className={styles.effortClearButton}
            aria-label="Clear unavailable effort"
            onClick={() => onChangeEffort(null)}
          >
            Use default
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** Shared pinned-search + provider-rail / cross-provider-results body reused by ModelPill and MobileSessionSettingsControl. */
export function ModelPickerBody<Provider extends string = AgentProvider>({
  groups, activeProvider, selection, searchQuery, onSearchQueryChange, viewedProvider, onViewedProviderChange, onPick,
  showBack = false, backLabel = 'Back to model settings', onBack, onClose, closeLabel = 'Close',
  searchLabel = 'Filter models', searchInputRef, backButtonRef,
}: Readonly<{
  groups: readonly ModelGroup<Provider>[];
  activeProvider: Provider;
  selection: ModelSelection;
  searchQuery: string;
  onSearchQueryChange: (next: string) => void;
  viewedProvider: Provider;
  onViewedProviderChange: (next: Provider) => void;
  onPick: (targetProvider: Provider, model: string | null, viaKeyboard?: boolean) => void;
  showBack?: boolean;
  backLabel?: string;
  onBack?: () => void;
  onClose?: () => void;
  closeLabel?: string;
  searchLabel?: string;
  searchInputRef?: RefObject<HTMLInputElement | null>;
  backButtonRef?: RefObject<HTMLButtonElement | null>;
}>) {
  const internalSearchRef = useRef<HTMLInputElement | null>(null);
  const modelsRootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = searchInputRef ?? internalSearchRef;
  const hasMultipleProviders = groups.length > 1;
  const allBlocked = groups.length > 0 && groups.every((group) => catalogReason(group).blocked !== null);
  const showSearch = groups.length > 0 && !allBlocked;
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const isSearching = normalizedQuery !== '';
  const showSplitRail = hasMultipleProviders && !isSearching && !allBlocked;
  const viewedGroup = groups.find((group) => group.provider === viewedProvider)
    ?? groups.find((group) => group.provider === activeProvider)
    ?? groups[0];

  const families = new Map<string, ModelGroup<Provider>[]>();
  for (const group of groups) {
    const { family } = providerAccount(group.provider);
    const members = families.get(family);
    if (members) members.push(group);
    else families.set(family, [group]);
  }
  const viewedFamily = viewedGroup && providerAccount(viewedGroup.provider).family;
  const accounts = viewedFamily ? families.get(viewedFamily) : undefined;

  const modelOptionElements = (): HTMLButtonElement[] => {
    const region = modelsRootRef.current?.querySelector<HTMLElement>('[role="group"][aria-label="Models"]');
    return region == null ? [] : Array.from(region.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)'));
  };
  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      const options = modelOptionElements();
      if (options.length === 0) return;
      event.preventDefault();
      options[0].focus();
    } else if (event.key === 'Enter' && isSearching && !event.nativeEvent.isComposing) {
      const options = modelOptionElements();
      if (options.length === 0) return;
      event.preventDefault();
      options[0].click();
    }
  };
  const handleRowKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const { key } = event;
    if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return;
    const options = modelOptionElements();
    const index = options.indexOf(event.currentTarget);
    if (index === -1) return;
    event.preventDefault();
    if (key === 'Home') options[0].focus();
    else if (key === 'End') options[options.length - 1].focus();
    else if (key === 'ArrowDown') options[(index + 1) % options.length].focus();
    else if (index === 0 && inputRef.current !== null) inputRef.current.focus();
    else options[(index - 1 + options.length) % options.length].focus();
  };
  const clearSearch = () => { onSearchQueryChange(''); inputRef.current?.focus(); };

  return (
    <div ref={modelsRootRef} className={styles.modelsBodyRoot}>
      {(showBack || showSearch || onClose !== undefined) && (
        <div className={styles.modelsHeader}>
          {showBack && onBack !== undefined && (
            <button ref={backButtonRef} type="button" className={styles.backButton} aria-label={backLabel} onClick={onBack}>
              <Icon name="chevron-left" size="sm" />
            </button>
          )}
          {showSearch ? (
            <div className={styles.searchBarInline}>
              <label className={styles.searchField}>
                <span className={styles.searchIcon} aria-hidden="true"><Icon name="search" size="sm" /></span>
                <input ref={inputRef} type="search" className={styles.searchInput} value={searchQuery} aria-label={searchLabel}
                  placeholder={hasMultipleProviders ? 'Search all models…' : 'Search models…'}
                  onChange={(event) => onSearchQueryChange(event.target.value)} onKeyDown={handleSearchKeyDown} />
              </label>
              {searchQuery !== '' && (
                <button type="button" className={styles.searchClear} aria-label="Clear search" onClick={clearSearch}>
                  <Icon name="close" size="sm" />
                </button>
              )}
            </div>
          ) : (
            <span className={styles.modelsHeaderTitle}>Select model</span>
          )}
          {onClose !== undefined && (
            <button type="button" className={styles.backButton} aria-label={closeLabel} onClick={onClose}>
              <Icon name="close" size="sm" />
            </button>
          )}
        </div>
      )}
      {allBlocked ? (
        <div className={styles.modelList} role="group" aria-label="Models"><UnavailableNoticeList groups={groups} /></div>
      ) : showSplitRail && viewedGroup !== undefined ? (
        <div className={styles.splitBody}>
          <div className={styles.providerRail} role="group" aria-label="Providers">
            {[...families].map(([family, members]) => {
              const target = members.find(group => group.provider === activeProvider) ?? members[0];
              const isViewed = family === viewedFamily;
              const isCurrent = target.provider === activeProvider;
              const isUnavailable = members.every(group => catalogReason(group).blocked !== null || group.availability?.status === 'unavailable');
              return (
                <button key={family} type="button" role="radio" aria-checked={isViewed}
                  data-nc-active={isViewed ? 'true' : 'false'} data-nc-unavailable={isUnavailable ? 'true' : 'false'}
                  className={styles.providerItem} onClick={() => onViewedProviderChange(target.provider)}>
                  <span className={styles.providerItemLabel}>{providerPresentation(family).label}</span>
                  {isUnavailable ? <span className={styles.providerDotMuted} aria-hidden="true" />
                    : isCurrent ? <span className={styles.providerDotCurrent} aria-hidden="true" /> : null}
                </button>
              );
            })}
          </div>
          <div className={styles.modelPane} role="group" aria-label="Models">
            {accounts && accounts.length > 1 && (
              <div className={styles.accounts} role="group" aria-label="Accounts">
                {accounts.map(group => (
                  <button key={group.provider} type="button" aria-pressed={group === viewedGroup}
                    data-nc-active={group === viewedGroup ? 'true' : 'false'} className={styles.providerItem}
                    onClick={() => onViewedProviderChange(group.provider)}>
                    {providerAccount(group.provider).account ?? 'Default'}
                  </button>
                ))}
              </div>
            )}
            <SingleGroupPane group={viewedGroup} activeProvider={activeProvider} selection={selection} onPick={onPick} onRowKeyDown={handleRowKeyDown} />
          </div>
        </div>
      ) : isSearching ? (
        <SearchResultsList groups={groups} activeProvider={activeProvider} selection={selection} query={normalizedQuery}
          onPick={onPick} onRowKeyDown={handleRowKeyDown} onClearSearch={clearSearch} />
      ) : groups[0] !== undefined ? (
        <div className={styles.modelList} role="group" aria-label="Models">
          <SingleGroupPane group={groups[0]} activeProvider={activeProvider} selection={selection} onPick={onPick} onRowKeyDown={handleRowKeyDown} />
        </div>
      ) : null}
    </div>
  );
}

/** One provider's model list (or unavailable callout when blocked or empty & unavailable). */
function SingleGroupPane<Provider extends string>({
  group, activeProvider, selection, onPick, onRowKeyDown,
}: Readonly<{
  group: ModelGroup<Provider>;
  activeProvider: Provider;
  selection: ModelSelection;
  onPick: (targetProvider: Provider, model: string | null, viaKeyboard?: boolean) => void;
  onRowKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}>) {
  const { blocked } = catalogReason(group);
  if (blocked !== null) {
    return <UnavailableNoticeList groups={[group]} />;
  }
  const section = buildGroupSection(group, activeProvider, selection, '');
  const unavailableEmpty = group.availability?.status === 'unavailable' && section.models.length === 0
    && group.selectionProblem === undefined;
  const fullProvider = providerLabel(group, group.provider);

  return (
    <>
      {section.authNotice !== null && (
        <div className={styles.reason} role="note">
          <SupportingText>{section.authNotice}</SupportingText>
        </div>
      )}
      {section.warningNotice !== null && (
        <div className={`${styles.reason} ${styles.warning}`} role="note">
          <SupportingText inheritColor>{section.warningNotice}</SupportingText>
        </div>
      )}
      {unavailableEmpty ? (
        group.acceptsUnavailableBlankTrack === true && group.defaultAvailable !== false && (
          <button
            type="button"
            className={styles.unavailableUseButton}
            disabled={group.provider === activeProvider && selection.model === null}
            onClick={(event) => onPick(group.provider, null, event.detail === 0)}
          >
            {group.provider === activeProvider && selection.model === null
              ? `Using ${fullProvider} when available`
              : `Use ${fullProvider} anyway`}
          </button>
        )
      ) : (
        <>
          {section.showDefault && (
            <ModelRow
              label={defaultRowLabel(group)}
              isSelected={group.provider === activeProvider && selection.model === null}
              isDisabled={group.defaultAvailable === false}
              onSelect={(viaKeyboard) => onPick(group.provider, null, viaKeyboard)}
              onKeyDown={onRowKeyDown}
            />
          )}
          {section.models.map((model) => (
            <ModelRow
              key={`${group.provider}:${model.id}`}
              entry={model} preference={group.newTrackDefault}
              label={modelRowLabel(model, section.models)}
              isSelected={group.provider === activeProvider && selection.model === model.model}
              onSelect={(viaKeyboard) => onPick(group.provider, model.model, viaKeyboard)}
              onKeyDown={onRowKeyDown}
            />
          ))}
          {section.emptyCatalogMessage !== null && (
            <div className={styles.pickerEmpty}>{section.emptyCatalogMessage}</div>
          )}
        </>
      )}
    </>
  );
}

/** Cross-provider search results shown while the user types in the search box. */
function SearchResultsList<Provider extends string>({
  groups, activeProvider, selection, query, onPick, onRowKeyDown, onClearSearch,
}: Readonly<{
  groups: readonly ModelGroup<Provider>[];
  activeProvider: Provider;
  selection: ModelSelection;
  query: string;
  onPick: (targetProvider: Provider, model: string | null, viaKeyboard?: boolean) => void;
  onRowKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  onClearSearch: () => void;
}>) {
  const showHeadings = groups.length > 1;
  const usableSections = groups
    .filter((group) => catalogReason(group).blocked === null)
    .map((group) => buildGroupSection(group, activeProvider, selection, query))
    .filter((section) => {
      const unavailableEmpty = section.group.availability?.status === 'unavailable'
        && section.models.length === 0
        && section.group.selectionProblem === undefined;
      return !unavailableEmpty && (section.showDefault || section.models.length > 0);
    });
  const matchingUnavailable = groups.filter((group) =>
    (catalogReason(group).blocked !== null
      || (group.availability?.status === 'unavailable' && (group.catalog?.models.length ?? 0) === 0 && group.selectionProblem === undefined))
    && providerSearchScore(group, query) > 0);
  const selectableUnavailable = matchingUnavailable.filter((group) =>
    catalogReason(group).blocked === null
    && group.acceptsUnavailableBlankTrack === true
    && group.defaultAvailable !== false);

  return (
    <div className={styles.modelList} role="group" aria-label="Models">
      {usableSections.map((section, index) => (
        <div key={section.group.provider} className={index > 0 ? `${styles.sectionGroup} ${styles.sectionSeparated}` : styles.sectionGroup}>
          {showHeadings && (
            <div className={styles.sectionHeading}>{providerLabel(section.group, section.group.provider)}</div>
          )}
          {section.warningNotice !== null && (
            <div className={`${styles.reason} ${styles.warning}`} role="note">
              <SupportingText inheritColor>{section.warningNotice}</SupportingText>
            </div>
          )}
          {section.showDefault && (
            <ModelRow
              label={defaultRowLabel(section.group)}
              isSelected={section.group.provider === activeProvider && selection.model === null}
              isDisabled={section.group.defaultAvailable === false}
              onSelect={(viaKeyboard) => onPick(section.group.provider, null, viaKeyboard)}
              onKeyDown={onRowKeyDown}
            />
          )}
          {section.models.map((model) => (
            <ModelRow
              key={`${section.group.provider}:${model.id}`}
              entry={model} preference={section.group.newTrackDefault}
              label={modelRowLabel(model, section.group.catalog?.models ?? [])}
              isSelected={section.group.provider === activeProvider && selection.model === model.model}
              onSelect={(viaKeyboard) => onPick(section.group.provider, model.model, viaKeyboard)}
              onKeyDown={onRowKeyDown}
            />
          ))}
        </div>
      ))}
      {matchingUnavailable.length > 0 && (
        <div className={usableSections.length > 0 ? `${styles.sectionGroup} ${styles.sectionSeparated}` : styles.sectionGroup}>
          <UnavailableNoticeList groups={matchingUnavailable} />
          {selectableUnavailable.map((group) => {
            const fullProvider = providerLabel(group, group.provider);
            const isActive = group.provider === activeProvider && selection.model === null;
            return (
              <button
                key={`use:${group.provider}`}
                type="button"
                className={styles.unavailableUseButton}
                disabled={isActive}
                onClick={(event) => onPick(group.provider, null, event.detail === 0)}
              >
                {isActive ? `Using ${fullProvider} when available` : `Use ${fullProvider} anyway`}
              </button>
            );
          })}
        </div>
      )}
      {usableSections.length === 0 && matchingUnavailable.length === 0 && (
        <div className={styles.pickerEmpty}>
          <span>No matching models</span>
          <button type="button" className={styles.unavailableUseButton} onClick={onClearSearch}>
            Show all models
          </button>
        </div>
      )}
    </div>
  );
}

function buildGroupSection<Provider extends string>(
  group: ModelGroup<Provider>,
  activeProvider: Provider,
  selection: ModelSelection,
  query: string,
) {
  const allModels: readonly CatalogEntry[] = group.catalog?.models ?? [];
  const models = query === ''
    ? allModels
    : allModels
      .map((model) => ({ model, score: modelSearchScore(group, model, query) }))
      .filter((entry) => entry.score > 0)
      .sort((left, right) => right.score - left.score)
      .map((entry) => entry.model);
  const fullProvider = providerLabel(group, group.provider);
  const showDefault = (group.defaultAvailable !== false || (group.provider === activeProvider && selection.model === null))
    && (query === '' || defaultModelSearchScore(group, query) > 0);

  const authNotice = group.selectionProblem !== undefined && group.availability?.authentication_notice != null
    ? group.availability.authentication_notice.text
    : null;
  const { reason, refused } = catalogReason(group);
  const warningNotice = reason !== null && !refused
    ? (group.acceptsUnavailableBlankTrack === true
      ? `${fullProvider} is unavailable: ${reason} ${unavailableCreationNote(fullProvider)}`
      : `${fullProvider} is unavailable: ${reason}`)
    : null;

  const unreachable = group.catalog !== null && group.catalog.source === 'unavailable';
  const emptyCatalogMessage = group.catalog !== null && allModels.length === 0 && reason === null && query === ''
    ? (unreachable
      ? (group.selectionProblem !== undefined
        ? `${group.provider} model catalog is unavailable`
        : providerPresentation(group.provider)?.unavailable ?? `${group.provider} is unavailable`)
      : 'No models available on this account')
    : null;

  return { group, models, showDefault, authNotice, warningNotice, emptyCatalogMessage };
}

/** Deduplicated unavailability callouts for blocked providers. */
function UnavailableNoticeList<Provider extends string>({
  groups,
}: Readonly<{
  groups: readonly ModelGroup<Provider>[];
}>) {
  const authNotices: { key: string; text: string }[] = [];
  const groupedReasons: { key: string; labels: string[]; reason: string; refused: boolean }[] = [];

  for (const group of groups) {
    if (group.selectionProblem !== undefined && group.availability?.authentication_notice != null) {
      authNotices.push({ key: `auth:${group.provider}`, text: group.availability.authentication_notice.text });
    }
    const { reason, refused } = catalogReason(group);
    if (reason === null) continue;
    const label = providerLabel(group, group.provider);
    const existing = groupedReasons.find((entry) => entry.reason === reason && entry.refused === refused);
    if (existing !== undefined) {
      existing.labels.push(label);
    } else {
      groupedReasons.push({ key: `reason:${group.provider}`, labels: [label], reason, refused });
    }
  }

  return <>
    {authNotices.map((notice) => (
      <div key={notice.key} className={styles.reason} role="note">
        <SupportingText>{notice.text}</SupportingText>
      </div>
    ))}
    {groupedReasons.map(({ key, labels, reason, refused }) => {
      const subject = labels.length === 1
        ? `${labels[0]} is unavailable`
        : `${labels.join(', ')} are unavailable`;
      const suffix = refused ? '' : ` ${unavailableCreationNote(labels.length === 1 ? labels[0] : 'the provider')}`;
      return (
        <div key={key} className={refused ? styles.reason : `${styles.reason} ${styles.warning}`} role="note">
          <SupportingText inheritColor={!refused}>
            {`${subject}: ${reason}${suffix}`}
          </SupportingText>
        </div>
      );
    })}
  </>;
}

function defaultRowLabel<Provider extends string>(group: ModelGroup<Provider>): ReactNode {
  const defaultName = defaultNameOf(group.catalog);
  const defaultEntry = defaultName === null ? undefined
    : group.catalog?.models.find((entry) => entry.model === defaultName || entry.resolved_model === defaultName);
  const resolved = routedModelLabel(defaultEntry?.display_name, defaultEntry?.model ?? defaultName) ?? defaultName;
  if (group.catalog?.default_source === 'acp_session') {
    return <ResolvedLabel name="Session settings" resolved={resolved ?? 'current'} />;
  }
  const name = group.catalog?.default_source === 'host' ? 'Host default'
    : group.newTrackDefault ? `Follow ${providerLabel(group, group.provider)}` : FOLLOW_DEFAULT_LABEL;
  return resolved === null ? name : <ResolvedLabel name={name} resolved={resolved} />;
}

function modelRowLabel(model: CatalogEntry, models: readonly CatalogEntry[]): ReactNode {
  const route = modelRouteHint(model, models);
  const detail = route ?? model.resolved_model;
  return detail === null
    ? model.display_name
    : <ResolvedLabel name={model.display_name} resolved={detail} stacked={route === model.model} />;
}

function ModelRow({
  label, isSelected, isDisabled = false, onSelect, onKeyDown, entry, preference,
}: Readonly<{
  label: ReactNode;
  entry?: CatalogEntry;
  preference?: ModelGroup['newTrackDefault'];
  isSelected: boolean;
  isDisabled?: boolean;
  onSelect: (viaKeyboard: boolean) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLButtonElement>) => void;
}>) {
  const saved = entry !== undefined && preference?.model === entry.model;
  const row = (
    <button
      type="button"
      role="radio"
      aria-checked={isSelected}
      disabled={isDisabled}
      className={styles.pickerRow}
      onKeyDown={onKeyDown}
      onClick={(event) => onSelect(event.detail === 0)}
    >
      <span className={styles.pickerRowLabel}>{label}</span>
      {saved && <span className={styles.defaultMark}>Perga default</span>}
      {isSelected && (
        <>
          <Icon name="check" size="sm" tone="accent" className={styles.pickerCheck} />
          <VisuallyHidden>Selected</VisuallyHidden>
        </>
      )}
    </button>
  );
  if (!preference || !entry) return row;
  return <div className={styles.modelChoice}>
    {row}
    <DropdownMenu alignment="end" button={{
      label: `Default options for ${entry.display_name}`, size: 'sm', variant: 'ghost',
      isIconOnly: true, icon: <Icon name="more" size="sm" />, isDisabled: preference.saving,
    }} items={[{
      label: saved ? 'Remove default' : 'Use and set as default',
      onClick: event => {
        if (!saved) onSelect(event.detail === 0);
        preference.onChange(saved ? null : entry.model);
      },
    }]} />
  </div>;
}

/**
 * On a single line, the resolved model gives way first when space runs out.
 * An identifier that distinguishes two matching names gets the full width of a second line.
 */
function ResolvedLabel({ name, resolved, stacked = false }: Readonly<{ name: string; resolved: string; stacked?: boolean }>) {
  return (
    <span className={stacked ? `${styles.resolvedRow} ${styles.stackedResolvedRow}` : styles.resolvedRow}>
      <span className={styles.resolvedName}>{name}</span>
      <span className={styles.resolvedId} title={resolved}>{resolved}</span>
    </span>
  );
}
