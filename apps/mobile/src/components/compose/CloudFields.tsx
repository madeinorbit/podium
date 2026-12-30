import { type CloudPickerPlan, resources, sizeLabel } from '@podium/client-core/cloud-place'
import { CLOUD_MACHINE_SIZES, type CloudPlace } from '@podium/model'
import { ComposeFieldRow } from './ComposeBody'

export function CloudFields({
  picker,
  busy,
  chooseCloud,
}: {
  picker: CloudPickerPlan
  busy: boolean
  chooseCloud: (place: CloudPlace) => void
}) {
  return (
    <>
      {picker.place.size ? (
        <ComposeFieldRow
          label="Size"
          value={sizeLabel[picker.place.size]}
          detail={resources(picker.place.size)}
          disabled={busy}
          items={CLOUD_MACHINE_SIZES.map((size) => ({
            id: size,
            label: sizeLabel[size],
            subtitle: resources(size),
            selected: size === picker.place.size,
            disabled: !picker.sizes.includes(size),
            onPress: () => chooseCloud({ ...picker.place, size }),
          }))}
        />
      ) : null}
      {picker.provider ? (
        <ComposeFieldRow
          label="Provider"
          value={picker.provider.label}
          detail={picker.provider.caption}
          disabled={busy}
          items={picker.providerOptions.map((option) => ({
            id: option.value || 'automatic',
            label: option.label,
            subtitle: option.caption,
            selected: option.value === picker.provider?.value,
            disabled: option.disabled,
            onPress: () => chooseCloud({ ...picker.place, provider: option.value || undefined }),
          }))}
        />
      ) : null}
    </>
  )
}
