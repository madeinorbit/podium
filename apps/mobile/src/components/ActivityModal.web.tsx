import type { ComponentProps } from 'react'
import { Modal as NativeModal, StyleSheet, View } from 'react-native'
import { useAppViewportHeight } from '../hooks/useAppViewportHeight'
import { useBackCloses } from '../lib/sheet-history'
import { SheetActivity } from '../lib/visible-content'

/**
 * Every modal on the phone website. It is portalled to the body, outside the
 * page root, so it brings the two things the root gives a page: the height
 * above the keyboard, and Back, which closes it before it leaves the page.
 */
export function ActivityModal({ children, ...props }: ComponentProps<typeof NativeModal>) {
  const visible = props.visible !== false
  const { onRequestClose } = props
  useBackCloses(
    visible,
    onRequestClose
      ? () => onRequestClose({} as Parameters<NonNullable<typeof onRequestClose>>[0])
      : undefined,
  )
  return (
    <SheetActivity visible={visible}>
      <NativeModal {...props}>
        <ModalFrame>{children}</ModalFrame>
      </NativeModal>
    </SheetActivity>
  )
}

function ModalFrame({ children }: Pick<ComponentProps<typeof NativeModal>, 'children'>) {
  const height = useAppViewportHeight()
  return <View style={[styles.frame, { height: height as number }]}>{children}</View>
}

const styles = StyleSheet.create({
  frame: { position: 'absolute', top: 0, left: 0, right: 0 },
})
