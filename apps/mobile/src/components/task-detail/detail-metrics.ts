import { Platform } from 'react-native'

export const WEB = Platform.OS === 'web'

/**
 * The task page's columns. iOS follows its native inset List (20pt text column,
 * headers inside the card's edge). The phone web uses one 20px screen gutter
 * for headings, cards and running text, and 16px inside every card.
 */
export const CARD_INSET = WEB ? 16 : 20
export const HEADING_INSET = WEB ? 0 : 20

/** A field that shows its own focus (its border, or being alone on a sheet)
 *  drops the browser's focus frame, which otherwise boxes it a second time. */
export const FIELD_RESET = WEB ? ({ outlineStyle: 'none' } as object) : null
