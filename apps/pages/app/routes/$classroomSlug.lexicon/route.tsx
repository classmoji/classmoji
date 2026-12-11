import { useLoaderData } from 'react-router';

import { LexiconPage } from '~/components/lexicon/page/LexiconPage.tsx';
import '~/styles/lexicon.css';
import '~/styles/lexicon-page.css';

export { loader } from './route.server.ts';

type LoaderData = Awaited<ReturnType<typeof import('./route.server.ts').loader>>;

export const meta = ({ data }: { data?: LoaderData }) => [
  { title: data ? `Lexicon · ${data.classroom.name}` : 'Lexicon' },
];

/** The class lexicon (`LexiconPage`), inside the classroom's pages layout. */
export default function LexiconRoute() {
  const data = useLoaderData<LoaderData>();
  return <LexiconPage data={data} />;
}
