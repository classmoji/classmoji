import { Pill } from '@classmoji/ui-components';
import { Table, Checkbox, Empty } from 'antd';

interface ImportModule {
  id: string;
  title: string;
  template?: string | null;
  type: string;
  _count?: { assignments?: number; quizzes?: number };
}

interface ModuleConfig {
  includeQuizzes: boolean;
}

interface ModuleImportTableProps {
  repositories: ImportModule[];
  selectedModules: Map<string, ModuleConfig>;
  onModuleToggle: (moduleId: string, checked: boolean) => void;
  onQuizToggle: (moduleId: string, checked: boolean) => void;
  /** Off (no quiz runtime here): the two quiz columns are left out. */
  quizzesOffered: boolean;
}

const ModuleImportTable = ({
  repositories,
  selectedModules,
  onModuleToggle,
  onQuizToggle,
  quizzesOffered,
}: ModuleImportTableProps) => {
  if (!repositories || repositories.length === 0) {
    return <Empty description="This classroom has no repositories to import" className="py-8" />;
  }

  const columns = [
    {
      title: '',
      dataIndex: 'selected',
      width: 50,
      render: (_: unknown, record: ImportModule) => (
        <Checkbox
          checked={selectedModules.has(record.id)}
          onChange={e => onModuleToggle(record.id, e.target.checked)}
        />
      ),
    },
    {
      title: 'Repository',
      dataIndex: 'title',
      render: (title: string, record: ImportModule) => (
        <div>
          <div className="font-medium">{title}</div>
          <div className="text-xs text-gray-500">{record.template}</div>
        </div>
      ),
    },
    {
      title: 'Type',
      dataIndex: 'type',
      width: 100,
      render: (type: string) => (
        <Pill hue={type === 'GROUP' ? 'indigo' : 'mint'}>
          {type === 'GROUP' ? 'Group' : 'Individual'}
        </Pill>
      ),
    },
    {
      title: 'Assignments',
      dataIndex: ['_count', 'assignments'],
      width: 100,
      align: 'center',
      render: (count: number) => count || 0,
    },
    {
      title: 'Quizzes',
      key: 'quizzes',
      dataIndex: ['_count', 'quizzes'],
      width: 100,
      align: 'center',
      render: (count: number) => count || 0,
    },
    {
      title: 'Include Quizzes',
      key: 'includeQuizzes',
      dataIndex: 'includeQuizzes',
      width: 120,
      align: 'center',
      render: (_: unknown, record: ImportModule) => {
        const config = selectedModules.get(record.id);
        const hasQuizzes = (record._count?.quizzes || 0) > 0;
        return (
          <Checkbox
            disabled={!selectedModules.has(record.id) || !hasQuizzes}
            checked={config?.includeQuizzes || false}
            onChange={e => onQuizToggle(record.id, e.target.checked)}
          />
        );
      },
    },
  ];

  return (
    <Table
      dataSource={repositories}
      columns={
        columns.filter(
          c => quizzesOffered || (c.key !== 'quizzes' && c.key !== 'includeQuizzes')
        ) as Parameters<typeof Table>[0]['columns']
      }
      rowKey="id"
      pagination={false}
      size="small"
      scroll={{ x: 'max-content' }}
      className="border border-gray-200 dark:border-neutral-700 rounded-lg"
    />
  );
};

export default ModuleImportTable;
