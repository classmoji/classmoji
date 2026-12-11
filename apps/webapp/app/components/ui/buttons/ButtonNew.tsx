import { Button } from '@classmoji/ui-components';
import { IconPlus } from '@tabler/icons-react';

interface ButtonNewProps {
  action?: () => void;
  children: React.ReactNode;
}

const ButtonNew = ({ action, children }: ButtonNewProps) => {
  return (
    <Button variant="primary" onClick={action ? action : () => {}}>
      <IconPlus size={16} />
      {children}
    </Button>
  );
};

export default ButtonNew;
