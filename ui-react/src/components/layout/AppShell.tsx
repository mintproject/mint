import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';

import { cn } from '@/lib/utils';

import { Footer } from './Footer';
import { Header } from './Header';
import { Sidebar } from './Sidebar';

interface AppShellProps {
  children: React.ReactNode;
}

/**
 * Pages with their own side column (a problem statement's task tree, a thread's steps): the
 * sidebar starts as its icon strip there, so the work gets the room.
 */
const OWN_COLUMN = /^\/modeling\/(problem-statement|thread)\/[^/]+/;

export function AppShell({ children }: AppShellProps) {
  const { pathname } = useLocation();
  const ownColumn = OWN_COLUMN.test(pathname);
  // The person's choice elsewhere, and their choice on the current own-column page, if any.
  const [collapsed, setCollapsed] = useState(false);
  const [ownColumnChoice, setOwnColumnChoice] = useState<boolean | null>(null);
  // Leaving such a page forgets the choice made there; the next one starts collapsed again.
  useEffect(() => {
    if (!ownColumn) setOwnColumnChoice(null);
  }, [ownColumn]);
  const sidebarCollapsed = ownColumn ? (ownColumnChoice ?? true) : collapsed;
  const toggleSidebar = () => {
    if (ownColumn) setOwnColumnChoice(!sidebarCollapsed);
    else setCollapsed((c) => !c);
  };

  // The strip and the footer are siblings of the content row, not of `main`, so
  // the shell keeps owning the viewport height and the scroll container is
  // still `main`. The footer is pinned to the bottom by that layout, not by
  // position: fixed.
  return (
    <div className="flex h-screen flex-col">
      <Header sidebarCollapsed={sidebarCollapsed} onToggleSidebar={toggleSidebar} />
      <div className="flex flex-1 overflow-hidden">
        <Sidebar collapsed={sidebarCollapsed} />
        <main className={cn('flex-1 overflow-y-auto p-6 transition-all duration-200')}>
          {children}
        </main>
      </div>
      <Footer />
    </div>
  );
}
