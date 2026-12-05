import { BottomTabBarHeightContext } from 'expo-router/build/react-navigation/bottom-tabs'
import { useContext } from 'react'

export function useTabBarInset(): number {
  return useContext(BottomTabBarHeightContext) ?? 0
}
