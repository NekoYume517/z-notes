import type { AttributeDef, ViewKind, ViewRow } from './types';
import { cellValue, columnsFromAttributes, groupRows } from './viewLogic';
import './views.css';

interface Props {
  kind: ViewKind;
  columns: AttributeDef[];
  rows: ViewRow[];
  groupBy?: string | null;
}

function TableView({ columns, rows }: Pick<Props, 'columns' | 'rows'>) {
  const fields = columnsFromAttributes(columns);
  return (
    <table>
      <thead>
        <tr>
          <th scope="col">标题</th>
          {fields.map(field => <th key={field.key} scope="col">{field.label}</th>)}
        </tr>
      </thead>
      <tbody>
        {rows.map(row => (
          <tr key={row.node.id}>
            <th scope="row">{row.node.title}</th>
            {fields.map(field => <td key={field.key}>{cellValue(row, field.attributeId)}</td>)}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function GroupedView({ kind, columns, rows, groupBy = null }: Props) {
  const calendar = kind === 'calendar';
  const groups = groupRows(rows, groupBy, columns);
  return (
    <>
      {calendar && !groupBy && <p>该日历视图未指定日期属性。</p>}
      {groups.map(group => (
        <section key={group.key}>
          <h3>
            {group.key || (calendar ? '无日期' : '未分组')}
            {!calendar && <small>{group.rows.length}</small>}
          </h3>
          <ul>
            {group.rows.map(({ node }) => <li key={node.id}>{node.title}</li>)}
          </ul>
        </section>
      ))}
    </>
  );
}

export default function ViewRenderer(props: Props) {
  const { kind, rows } = props;
  return (
    <div className="note-view" data-view={kind}>
      {kind === 'table' ? <TableView {...props} /> :
        kind === 'board' || kind === 'calendar' ? <GroupedView {...props} /> : (
          <ul>
            {rows.map(({ node, group }) => (
              <li key={node.id}>{node.title}{group && <small>{group}</small>}</li>
            ))}
          </ul>
        )}
      {!rows.length && <p>没有符合当前视图的条目。</p>}
    </div>
  );
}
