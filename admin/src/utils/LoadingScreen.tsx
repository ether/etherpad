import {useStore} from "../store/store.ts";
import * as Dialog from '@radix-ui/react-dialog';
import {VisuallyHidden} from '@radix-ui/react-visually-hidden';
import {useTranslation} from 'react-i18next';
import brand from './brand.svg'

export const LoadingScreen = ()=>{
  const showLoading = useStore(state => state.showLoading)
  const {t} = useTranslation()

  return <Dialog.Root open={showLoading}><Dialog.Portal>
    <Dialog.Overlay className="loading-screen" />
    <Dialog.Content  className="loading-screen-content">
      <VisuallyHidden asChild><Dialog.Title>{t('admin.loading')}</Dialog.Title></VisuallyHidden>
      <VisuallyHidden asChild><Dialog.Description>{t('admin.loading_description')}</Dialog.Description></VisuallyHidden>
      {/* brand.svg contains SMIL animations (lines draw in, cursor blinks); it is the loading animation */}
      <img className="loading-screen-logo" src={brand} alt=""/>
    </Dialog.Content>
  </Dialog.Portal>
  </Dialog.Root>
}
