// Anchored floating card for mobile session model, reasoning effort, and permission mode.
// Step 1 ('overview') shows full current model + provider, instant Reasoning Effort controls,
// and Permission mode. Step 2 ('models') reuses the shared searchable `ModelPickerBody`.

import { useEffect, useRef, type KeyboardEvent } from 'react';
import type { PermissionModeOptionDto } from '../../../../../core/api/perga-v1.ts';
import type { ModelSelection } from '../../../../../core/domain/conversation.ts';
import { providerAccount } from '../../../../../core/domain/provider-presentation.ts';
import type { AgentProvider } from '../../../../../core/domain/presentation-types.ts';
import { Icon } from '../../../ui/icon/public.tsx';
import { Popover } from '../../../ui/popover/public.tsx';
import { useState } from '../../../ui/state/public.ts';
import { useVisibleViewport } from '../../../ui/viewport/public.ts';
import { ModelPickerBody, useOptimisticModelSelection } from './model-pill.tsx';
import {
  catalogReason,
  effortsFor,
  FOLLOW_DEFAULT_LABEL,
  providerLabel,
  resolveActiveModelLabel,
  resolveDefaultLabel,
  visibleModelGroups,
  type ModelGroup,
} from './model-selection.ts';
import { PERMISSION_NOTE } from './setting-pill.tsx';
import styles from './mobile-session-settings-sheet.module.css';

type SheetView = 'overview' | 'models';

function shortEffortLabel(value: string): string {
  const lower = value.toLowerCase();
  if (lower === 'medium') return 'Med';
  if (lower === 'minimal') return 'Min';
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** Standard WAI-ARIA radiogroup keyboard navigation (Arrow keys + Home/End move focus and select). */
function handleRadioKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
  const { key } = event;
  if (key !== 'ArrowDown' && key !== 'ArrowRight' && key !== 'ArrowUp' && key !== 'ArrowLeft' && key !== 'Home' && key !== 'End') {
    return;
  }
  const group = event.currentTarget.closest<HTMLElement>('[role="radiogroup"]');
  if (group === null) return;
  const radios = Array.from(group.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)'));
  if (radios.length === 0) return;
  const currentIndex = radios.indexOf(event.currentTarget);
  let nextIndex = currentIndex === -1 ? 0 : currentIndex;
  if (key === 'Home') nextIndex = 0;
  else if (key === 'End') nextIndex = radios.length - 1;
  else if (key === 'ArrowDown' || key === 'ArrowRight') nextIndex = (nextIndex + 1) % radios.length;
  else nextIndex = (nextIndex - 1 + radios.length) % radios.length;
  event.preventDefault();
  const target = radios[nextIndex];
  target.focus();
  target.click();
}

export type MobileSessionSettingsControlProps<Provider extends string = AgentProvider> = Readonly<{
  groups: readonly ModelGroup<Provider>[];
  provider: Provider;
  selection: ModelSelection;
  onChangeModel: (next: ModelSelection, provider: Provider) => void;
  modelDisabled?: boolean;
  appliesNextTurn?: boolean;
  permission?: Readonly<{
    mode: string;
    options: readonly PermissionModeOptionDto[];
    onChange: (mode: string) => void;
    disabled?: boolean;
  }>;
}>;

/** Whisper-quiet trigger above the mobile Chat composer + anchored Popover card. */
export function MobileSessionSettingsControl<Provider extends string = AgentProvider>({
  groups,
  provider,
  selection,
  onChangeModel,
  modelDisabled = false,
  appliesNextTurn = false,
  permission,
}: MobileSessionSettingsControlProps<Provider>) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<SheetView>('overview');
  const [searchQuery, setSearchQuery] = useState('');
  const [viewedProvider, setViewedProvider] = useState<Provider>(provider);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const overviewBodyRef = useRef<HTMLDivElement | null>(null);
  const changeModelButtonRef = useRef<HTMLButtonElement | null>(null);
  const pendingFocusRef = useRef<'change-model' | 'overview-effort' | 'card' | null>(null);
  const visibleViewport = useVisibleViewport(open);

  const {
    activeProvider,
    activeSelection,
    hasPending,
    setOptimistic,
    clearOptimistic,
  } = useOptimisticModelSelection(open, provider, selection);

  const shown = visibleModelGroups(groups, activeProvider);
  const activeGroup = shown.find((group) => group.provider === activeProvider);
  const modelName = resolveActiveModelLabel(activeGroup, activeSelection);
  const resolvedDefaultLabel = resolveDefaultLabel(activeGroup);
  const activeProviderName = providerLabel(activeGroup, activeProvider);

  const activeReason = activeGroup === undefined ? { reason: null, refused: false, blocked: null } : catalogReason(activeGroup);
  const activeBlockedReason = activeReason.blocked;
  const { efforts, effortDefault } = effortsFor(activeGroup, activeSelection.model);
  const visibleEfforts = activeBlockedReason !== null ? [] : efforts;
  const effectiveEffort = activeSelection.reasoning_effort ?? effortDefault;
  const modelAndEffort = effectiveEffort !== null
    ? `${modelName} · ${shortEffortLabel(effectiveEffort)}`
    : modelName;

  const { account } = providerAccount(activeProvider);
  const triggerLabel = account === null ? modelAndEffort : `${account} · ${modelAndEffort}`;

  const providerNotices = shown.flatMap((group) => {
    const { blocked, reason } = catalogReason(group);
    const notice = blocked ?? (group.selectionProblem !== undefined ? reason : null);
    if (notice === null) return [];
    const pName = providerLabel(group, group.provider);
    return [{ provider: group.provider, text: shown.length > 1 ? `${pName} · ${notice}` : notice }];
  });

  const hasSelectableModels = shown.some((group) => {
    if (catalogReason(group).blocked !== null) return false;
    const count = group.catalog?.models.length ?? 0;
    return group.defaultAvailable !== false || count > 0 || (group.provider === activeProvider && activeSelection.model === null);
  });
  const effectiveView: SheetView = hasSelectableModels && !modelDisabled ? view : 'overview';

  const unavailableEffort = activeBlockedReason === null
    && activeSelection.reasoning_effort !== null
    && !visibleEfforts.some((entry) => entry.reasoning_effort === activeSelection.reasoning_effort)
    ? activeSelection.reasoning_effort
    : null;

  const effortChoices: Array<Readonly<{
    key: string;
    value: string | null;
    label: string;
    selected: boolean;
    disabled: boolean;
  }>> = visibleEfforts.length === 0 && unavailableEffort === null ? [] : [
    {
      key: 'default',
      value: null,
      label: 'Default',
      selected: activeSelection.reasoning_effort === null,
      disabled: false,
    },
    ...visibleEfforts.map((entry) => ({
      key: entry.reasoning_effort,
      value: entry.reasoning_effort,
      label: shortEffortLabel(entry.reasoning_effort),
      selected: activeSelection.reasoning_effort === entry.reasoning_effort,
      disabled: false,
    })),
    ...(unavailableEffort === null ? [] : [{
      key: `unavailable:${unavailableEffort}`,
      value: unavailableEffort,
      label: shortEffortLabel(unavailableEffort),
      selected: true,
      disabled: true,
    }]),
  ];

  const effectivePermissionMode = permission !== undefined && permission.options.length > 0
    ? (permission.options.some((opt) => opt.id === permission.mode)
      ? permission.mode
      : (permission.options.find((opt) => opt.isDefault) ?? permission.options[0]).id)
    : null;
  const hasPermissionOptions = permission !== undefined && permission.options.length > 0;
  const hasControls = hasSelectableModels || effortChoices.length > 0 || hasPermissionOptions || providerNotices.length > 0;
  const triggerDisabled = !hasControls || (modelDisabled && (permission === undefined || permission.disabled === true));

  const selectedEffortIndex = effortChoices.findIndex((choice) => choice.selected && !choice.disabled);
  const activeEffortTabIndex = selectedEffortIndex >= 0 ? selectedEffortIndex : 0;

  const selectedPermissionIndex = hasPermissionOptions
    ? permission.options.findIndex((opt) => opt.id === effectivePermissionMode)
    : -1;
  const activePermissionTabIndex = selectedPermissionIndex >= 0 ? selectedPermissionIndex : 0;

  useEffect(() => {
    if (!open) return;
    if (effectiveView === 'overview' && overviewBodyRef.current !== null) {
      overviewBodyRef.current.scrollTop = 0;
    }
    const target = pendingFocusRef.current;
    if (target === null) return;
    pendingFocusRef.current = null;
    if (target === 'change-model') {
      changeModelButtonRef.current?.focus();
    } else if (target === 'overview-effort') {
      const effortRadio = cardRef.current?.querySelector<HTMLButtonElement>('[role="radiogroup"][aria-label="Reasoning effort"] [role="radio"][tabindex="0"]:not(:disabled)');
      (effortRadio ?? changeModelButtonRef.current ?? cardRef.current)?.focus();
    } else {
      cardRef.current?.focus();
    }
  }, [open, effectiveView]);

  const handleOpenChange = (nextOpen: boolean) => {
    setSearchQuery('');
    setView('overview');
    clearOptimistic();
    pendingFocusRef.current = null;
    setOpen(nextOpen && !triggerDisabled);
  };

  const openModelsView = () => {
    if (modelDisabled || !hasSelectableModels) return;
    setSearchQuery('');
    const initialProvider = shown.some((group) => group.provider === activeProvider && catalogReason(group).blocked === null)
      ? activeProvider
      : (shown.find((group) => catalogReason(group).blocked === null)?.provider ?? activeProvider);
    setViewedProvider(initialProvider);
    // Keep search unfocused on mobile so the soft keyboard opens only when the user taps it.
    pendingFocusRef.current = 'card';
    setView('models');
  };

  const returnToOverview = (focusTarget: 'change-model' | 'overview-effort' | 'card') => {
    setSearchQuery('');
    pendingFocusRef.current = focusTarget;
    setView('overview');
  };

  const pickModel = (targetProvider: Provider, model: string | null, viaKeyboard = false) => {
    if (modelDisabled) return;
    if (targetProvider !== activeProvider || model !== activeSelection.model) {
      const nextSelection: ModelSelection = { model, reasoning_effort: null };
      setOptimistic(targetProvider, nextSelection);
      onChangeModel(nextSelection, targetProvider);
    }
    const targetGroup = shown.find((group) => group.provider === targetProvider);
    const targetBlocked = targetGroup === undefined || catalogReason(targetGroup).blocked !== null;
    const targetHasEfforts = !targetBlocked && effortsFor(targetGroup, model).efforts.length > 0;
    returnToOverview(viaKeyboard ? (targetHasEfforts ? 'overview-effort' : 'change-model') : 'card');
  };

  const pickEffort = (nextEffort: string | null) => {
    if (nextEffort === activeSelection.reasoning_effort) return;
    const nextSelection: ModelSelection = { model: activeSelection.model, reasoning_effort: nextEffort };
    if (hasPending) {
      setOptimistic(activeProvider, nextSelection);
    }
    onChangeModel(nextSelection, activeProvider);
  };

  const chosen = activeSelection.model === null
    ? undefined
    : activeGroup?.catalog?.models.find((entry) => entry.model === activeSelection.model);
  const summaryMeta = activeSelection.model === null
    ? (resolvedDefaultLabel !== null ? `${activeProviderName} · ${FOLLOW_DEFAULT_LABEL}` : activeProviderName)
    : (chosen?.resolved_model != null && chosen.resolved_model !== modelName
      ? `${activeProviderName} · ${chosen.resolved_model}`
      : activeProviderName);
  const activeProviderNotice = activeGroup === undefined
    ? null
    : (activeReason.blocked ?? (activeGroup.selectionProblem !== undefined ? activeReason.reason : null));
  const cardMaxBlockSize = `${Math.max(220, Math.min(448, Math.round(visibleViewport.height - 88)))}px`;

  const cardContent = (
    <div
      ref={cardRef}
      tabIndex={-1}
      className={styles.floatingCard}
      style={{ maxBlockSize: cardMaxBlockSize }}
    >
      {effectiveView === 'models' ? (
        <div className={styles.modelsShell}>
          <ModelPickerBody
            groups={shown}
            activeProvider={activeProvider}
            selection={activeSelection}
            searchQuery={searchQuery}
            onSearchQueryChange={setSearchQuery}
            viewedProvider={viewedProvider}
            onViewedProviderChange={setViewedProvider}
            onPick={pickModel}
            showBack
            backLabel="Back to session settings"
            onBack={() => returnToOverview('change-model')}
            onClose={() => handleOpenChange(false)}
            closeLabel="Close session model and mode"
            searchLabel="Search models"
          />
        </div>
      ) : (
        <>
          <header className={styles.header}>
        <h2 className={styles.title}>Session model &amp; mode</h2>
        <button
          type="button"
          className={styles.closeButton}
          aria-label="Close session model and mode"
          onClick={() => handleOpenChange(false)}
        >
          <Icon name="close" size="sm" />
        </button>
      </header>

      <div ref={overviewBodyRef} className={styles.body}>
        {!hasSelectableModels && providerNotices.map(({ provider: noticeProvider, text }) => (
          <p key={noticeProvider} className={styles.note} role="note">{text}</p>
        ))}

        {hasSelectableModels && (
          <section className={styles.section} aria-label="Provider and model">
            <h3 className={styles.sectionTitle}>Provider &amp; model</h3>
            <div className={styles.groupCard}>
              <button
                ref={changeModelButtonRef}
                type="button"
                className={styles.summaryRow}
                aria-label={`Change model: ${modelName}, ${activeProviderName}`}
                disabled={modelDisabled}
                onClick={openModelsView}
              >
                <span className={styles.modelIcon} aria-hidden="true">
                  <Icon name="agent" size="sm" />
                </span>
                <span className={styles.modelCopy}>
                  <span className={styles.summaryModelName}>{modelName}</span>
                  <span className={styles.modelMeta}>{summaryMeta}</span>
                </span>
                <span className={styles.summaryTrailing}>
                  <span className={styles.changeAction}>Change</span>
                  <Icon name="chevron-right" size="sm" />
                </span>
              </button>
            </div>
            {activeProviderNotice !== null && (
              <p className={styles.note} role="note">
                {shown.length > 1 ? `${activeProviderName} · ${activeProviderNotice}` : activeProviderNotice}
              </p>
            )}
          </section>
        )}

        {effortChoices.length > 0 && (
          <section className={styles.section} aria-label="Reasoning effort">
            <h3 className={styles.sectionTitle}>Reasoning</h3>
            <div className={styles.groupCard}>
              <div className={styles.settingRow}>
                <span className={styles.settingLabel}>
                  <span className={styles.settingIcon} aria-hidden="true">
                    <Icon name="sliders" size="sm" />
                  </span>
                  <span>Effort</span>
                </span>
                <div
                  className={styles.segmented}
                  role="radiogroup"
                  aria-label="Reasoning effort"
                >
                  {effortChoices.map((choice, index) => (
                    <button
                      key={choice.key}
                      type="button"
                      role="radio"
                      aria-checked={choice.selected}
                      tabIndex={index === activeEffortTabIndex ? 0 : -1}
                      disabled={modelDisabled || choice.disabled}
                      className={`${styles.segment} ${choice.selected ? styles.segmentActive : ''}`}
                      onKeyDown={handleRadioKeyDown}
                      onClick={() => {
                        if (choice.selected) return;
                        pickEffort(choice.value);
                      }}
                    >
                      {choice.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </section>
        )}

        {hasPermissionOptions && (
          <section className={styles.section} aria-label="Permission mode">
            <h3 className={styles.sectionTitle}>Permission</h3>
            <ul
              className={styles.groupCard}
              role="radiogroup"
              aria-label="Permission mode"
            >
              {permission.options.map((opt, index) => {
                const active = effectivePermissionMode === opt.id;
                const danger = opt.tone === 'danger';
                return (
                  <li
                    key={opt.id}
                    className={`${styles.groupItem} ${active ? styles.groupItemSelected : ''} ${danger ? styles.permissionDanger : ''}`}
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={active}
                      tabIndex={index === activePermissionTabIndex ? 0 : -1}
                      disabled={permission.disabled === true}
                      className={styles.permissionRow}
                      onKeyDown={handleRadioKeyDown}
                      onClick={() => { if (opt.id !== effectivePermissionMode) permission.onChange(opt.id); }}
                    >
                      <span className={styles.modelIcon} aria-hidden="true">
                        <Icon name="shield" size="sm" />
                      </span>
                      <span className={styles.modelCopy}>
                        <span className={styles.permissionName}>{opt.label}</span>
                        {opt.description !== '' && (
                          <span className={styles.permissionDescription}>{opt.description}</span>
                        )}
                      </span>
                      <span className={styles.modelTrailing} aria-hidden="true">
                        <Icon name={active ? 'check' : 'chevron-right'} size="sm" />
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {appliesNextTurn && (
          <p className={styles.note} role="note">{PERMISSION_NOTE}</p>
        )}
      </div>
        </>
      )}
    </div>
  );

  return (
    <Popover
      placement="above"
      alignment="start"
      width="min(calc(100vw - var(--space-6)), 23rem)"
      label="Session model and mode"
      hasCloseButton={false}
      isOpen={open && !triggerDisabled}
      onOpenChange={(next) => handleOpenChange(next)}
      isEnabled={!triggerDisabled}
      content={cardContent}
    >
      <button
        type="button"
        className={`${styles.trigger} ${open ? styles.triggerOpen : ''}`}
        aria-label={`Session model and mode: ${triggerLabel}`}
        disabled={triggerDisabled}
      >
        <span className={styles.triggerText}>{triggerLabel}</span>
        <span className={styles.triggerChevron} aria-hidden="true">
          <Icon name="chevron-down" size="sm" />
        </span>
      </button>
    </Popover>
  );
}
