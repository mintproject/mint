import { createContext } from 'react';

/**
 * Where a step draws its title and description: the thread page's header row, beside the
 * full-screen button. Absent outside that page, where the step draws them above its content.
 */
export const StepHeaderSlot = createContext<HTMLElement | null>(null);
