import {useStore} from "../store/store.ts";
import {useNavigate} from "react-router-dom";
import {SubmitHandler, useForm} from "react-hook-form";
import {Eye, EyeOff} from "lucide-react";
import {useEffect, useState} from "react";
import {useTranslation} from "react-i18next";

// sessionStorage key the Log out button sets so that the login page can confirm the logout.
export const LOGGED_OUT_FLAG = 'etherpad-admin-logged-out'

type Inputs = {
  username: string
  password: string
}

export const LoginScreen = ()=>{
  const navigate = useNavigate()
  const [passwordVisible, setPasswordVisible] = useState<boolean>(false)
  const {t} = useTranslation()

  // Set by the Log out button just before it loads this page: say that the logout worked, once.
  useEffect(() => {
    if (sessionStorage.getItem(LOGGED_OUT_FLAG) == null) return
    sessionStorage.removeItem(LOGGED_OUT_FLAG)
    useStore.getState().setToastState({
      open: true,
      title: t('admin_login.logged_out'),
      success: true
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const {
    register,
    handleSubmit} = useForm<Inputs>()

  const login: SubmitHandler<Inputs> = ({username,password})=>{
    fetch('/admin-auth/', {
      method: 'POST',
      headers:{
        Authorization: `Basic ${btoa(`${username}:${password}`)}`
      }
    }).then(r=>{
      if(!r.ok) {
        useStore.getState().setToastState({
          open: true,
          title: t('admin_login.failed'),
          success: false
        })
      } else {
        navigate('/')
      }
    }).catch(e=>{
      console.error(e)
    })
  }

  return <div className="login-background login-page">
    <div className="login-box login-form">
      <h1 className="login-title">{t('admin_login.title')}</h1>
      <form className="login-inner-box input-control" onSubmit={handleSubmit(login)}>
        <div>{t('admin_login.username')}</div>
        <input {...register('username', {
          required: true
        })} className="login-textinput input-control" type="text" placeholder={t('admin_login.username')}/>
        <div>{t('admin_login.password')}</div>
        <span className="icon-input">
            <input {...register('password', {
              required: true
            })} className="login-textinput" type={passwordVisible?"text":"password"} placeholder={t('admin_login.password')}/>
          {passwordVisible? <Eye onClick={()=>setPasswordVisible(!passwordVisible)}/> :
            <EyeOff onClick={()=>setPasswordVisible(!passwordVisible)}/>}
          </span>
        <input type="submit" value={t('admin_login.submit')} className="login-button"/>
      </form>
    </div>
  </div>
}
