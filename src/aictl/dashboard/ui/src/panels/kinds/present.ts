import { stamp, tailPath } from '../../design/format'
import type { FieldRef, PanelContext } from '../types'
import { presentation } from './model'

/** How many folders a path column keeps before the file name. */
export const PATH_PARTS = 2

/**
 * A board column as shown: the catalog's label, unit and format (presentation), with the board's one time format
 * (stamp: "14:20" today, "Nov 4 14:20" before) and a path shown by its last parts. `describe` is what the column
 * means, from the catalog when it has the datapoint, for the hover of each cell.
 */
export function boardPresentation(ctx: PanelContext, field: FieldRef) {
  const base = presentation(ctx, field)
  const metadata = ctx.metadata(field.datapoint ?? field.path)
  const time = metadata?.format === 'datetime' || base.unit === 'epoch_s' || (!metadata?.format && field.format === 'timestamp')
  const path = field.format === 'path'
  const format = time ? (value: string | number | boolean) => typeof value === 'number' ? stamp(value * (field.scale ?? 1)) : String(value)
    : path ? (value: string | number | boolean) => typeof value === 'string' ? tailPath(value, PATH_PARTS) : base.format(value)
      : base.format
  return { ...base, format, path, describe: metadata?.description }
}
