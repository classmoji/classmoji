import React from 'react';
import TextLink from '~/components/ui/links/TextLink';

interface ExternalLinkProps {
  children: React.ReactNode;
  href: string;
}

/** A link that opens in a new tab, drawn as every other text link is. */
const ExternalLink = ({ children, href }: ExternalLinkProps) => {
  return (
    <TextLink href={href} target="_blank" rel="noopener noreferrer" important>
      {children}
    </TextLink>
  );
};

export default ExternalLink;
