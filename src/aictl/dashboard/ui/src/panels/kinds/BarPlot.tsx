import { Chart } from '../../ui/Chart'

type Props = Omit<Parameters<typeof Chart>[0], 'series'> & { seriesLabel?: string }

export function BarPlot(props: Props) {
  return <Chart {...props} bars series={[{ label: props.seriesLabel ?? props.label }]} />
}
