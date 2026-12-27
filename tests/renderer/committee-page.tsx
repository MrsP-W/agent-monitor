import type { ComponentProps } from 'react'
import { DispatchCommittee, useOpenCase } from '../../src/renderer/workbench/DispatchCommittee.tsx'

/** 不带清单的立项页：和调度页一样，看哪一份由 openCase 定，没选过就是清单上的第一份。 */
export function Committee(props: Omit<ComponentProps<typeof DispatchCommittee>, 'open' | 'list'>) {
  return <DispatchCommittee {...props} open={useOpenCase(props.snapshot)} />
}
