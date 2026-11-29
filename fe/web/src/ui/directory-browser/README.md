# Directory browser

## Visual contract

The browser fills its host surface so Dialog can present it as a child view or a field can use it inline; it never creates a portal or second modal because nested modal ownership breaks Escape and focus restoration.

The path field, navigation actions, and error banner use Perga's UI primitives.
The path uses monospace so its separators are easy to scan. The bounded list
scrolls within the panel and keeps its existing entries visible during loading.
Separate empty states distinguish an empty directory from a filtered result.

## Accessibility contract

The editable absolute path is a combobox controlling a listbox; options retain focus on the input through `aria-activedescendant` so typing and navigation share one focus target. Directory mode skips files, while file mode may select them — they stay listed and `aria-disabled`, not hidden, so both readings of the directory hold the same entries. Slash descends, Escape cancels, and clean-path Enter confirms the current directory. The parent button issues the same load that typing the parent path and pressing Enter issues; it is disabled exactly when the listing has no parent. Loading is announced and a double animation frame restores input focus after async layout so a parent transition cannot steal it. This primitive declares no dialog role because its host owns modality.

## Test contract

The injected `ListDirectory` port keeps listing behavior independent of business APIs. Pure path tests lock canonical trailing-slash and join semantics; DOM tests cover loading, validation, filtering reset, keyboard navigation, parent navigation and its unavailable case, the two empty rows, cancellation, selection, and post-load focus.

## Deliberately not done

No fuzzy or scored matching (#433): the filter is the prefix the typed basename spells. No breadcrumb trail — the editable path is the trail, and a second control naming the same value would need its own truncation rule for deep paths.
