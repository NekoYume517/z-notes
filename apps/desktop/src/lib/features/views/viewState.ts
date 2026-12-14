import type {
  AttributeDef,
  FilterNode,
  RowGroup,
  SortSpec,
  ViewDefinition,
  ViewKind,
  ViewQueryResult,
  ViewRow,
} from './types';
import {
  applyFilter,
  applySort,
  groupRows,
  parseFilter,
  parseGroupBy,
  parseSort,
} from './viewLogic';

export class ViewState {
  view: ViewDefinition | null = null;
  columns: AttributeDef[] = [];
  rows: ViewRow[] = [];
  filter: FilterNode | null = null;
  sort: SortSpec[] = [];
  groupBy: string | null = null;

  /** Seed the state from an executed view query. */
  load(result: ViewQueryResult): void {
    this.view = result.view;
    this.columns = result.columns;
    this.rows = result.rows;
    this.filter = parseFilter(result.view.filter);
    this.sort = parseSort(result.view.sort);
    this.groupBy = parseGroupBy(result.view.group_by);
  }

  /** The active view kind (defaults to `table` before a view is loaded). */
  get kind(): ViewKind {
    return this.view?.view_type ?? 'table';
  }

  /** Rows after applying the current filter and sort. */
  get visibleRows(): ViewRow[] {
    return applySort(
      applyFilter(this.rows, this.filter, this.columns),
      this.sort,
      this.columns,
    );
  }

  /** Visible rows grouped by the current group field. */
  get groups(): RowGroup[] {
    return groupRows(this.visibleRows, this.groupBy, this.columns);
  }

  setFilter(filter: FilterNode | null): void {
    this.filter = filter;
  }

  setSort(sort: SortSpec[]): void {
    this.sort = sort;
  }

  setGroupBy(field: string | null): void {
    this.groupBy = field;
  }
}

/** Create an empty `ViewState`. */
export function createViewState(): ViewState {
  return new ViewState();
}
