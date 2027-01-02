import {useEffect, useState} from 'react'
import './App.css'
import {connect} from 'socket.io-client'
import {isJSONClean} from './utils/utils.ts'
import {NavLink, Outlet, useNavigate} from "react-router-dom";
import {LOGGED_OUT_FLAG} from "./pages/LoginScreen.tsx";
import {useStore} from "./store/store.ts";
import {LoadingScreen} from "./utils/LoadingScreen.tsx";
import {Trans, useTranslation} from "react-i18next";
import {Cable, Construction, Crown, NotepadText, Wrench, PhoneCall, LucideMenu, Bell, Users, LogOut} from "lucide-react";
import {UpdateBanner} from "./components/UpdateBanner";

const WS_URL = import.meta.env.DEV ? 'http://localhost:9001' : ''

// securityContact rejection reason codes from the server; anything else
// (an older server sends nothing) means "none rejected".
const rejectionCodes = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []

export const App = () => {
  const setSettings = useStore(state => state.setSettings);
  const erasureEnabled = useStore(state => state.gdprAuthorErasureEnabled)
  const {t} = useTranslation()
  const navigate = useNavigate()
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(true)
  // Ends the admin session on the server. Only a confirmed logout leaves the page: it then loads
  // the login page afresh, so nothing the admin pages loaded stays in memory. Otherwise the admin
  // is told that the logout failed and stays logged in.
  const logout = () => {
    fetch('/admin-auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {'X-Requested-With': 'XMLHttpRequest'},
    }).then((res) => {
      if (res.status !== 204) throw new Error(`logout answered ${res.status}`)
      sessionStorage.setItem(LOGGED_OUT_FLAG, '1')
      window.location.replace(`${import.meta.env.BASE_URL}/login`.replace(/\/\/+/g, '/'))
    }).catch((err) => {
      console.error(err)
      useStore.getState().setToastState({
        open: true,
        title: t('admin.logout_failed'),
        success: false
      })
    })
  }
  const updateStatus = useStore(state => state.updateStatus)
  const version = updateStatus?.currentVersion ?? null

  useEffect(() => {
    fetch('/admin-auth/', {method: 'POST'}).then((value) => {
      if (!value.ok) navigate('/login')
    }).catch(() => navigate('/login'))
  }, []);

  useEffect(() => {
    document.title = t('admin.page-title')
    useStore.getState().setShowLoading(true);

    // The admin namespaces accept a handshake when the browser reports it as
    // same-origin (Sec-Fetch-Site) or when it carries this session's admin
    // socket token. The token comes from a same-origin endpoint and is fetched
    // again on every (re)connect, so it survives session rotation and server
    // restarts and works behind any reverse proxy.
    // Set when the token request says we have no admin session, so that a
    // rejected handshake is reported as a login problem, not an origin one.
    let notAdmin = false;
    const socketAuth = (cb: (data: object) => void) => {
      fetch('/admin-auth/socket-token', {credentials: 'same-origin'})
          .then((r) => {
            notAdmin = r.status === 401 || r.status === 403;
            return r.ok ? r.json() : {};
          })
          .then((body: {token?: string}) =>
            cb(typeof body?.token === 'string' ? {adminSocketToken: body.token} : {}))
          .catch(() => cb({}));
    };
    const settingSocket = connect(`${WS_URL}/settings`, {transports: ['websocket'], auth: socketAuth});
    const pluginsSocket = connect(`${WS_URL}/pluginfw/installer`, {transports: ['websocket'], auth: socketAuth})
    // When the server explicitly rejects us for not being admin, we must
    // NOT reconnect on the subsequent `disconnect` event — otherwise the
    // socket cycles forever (connect → admin_auth_error → server
    // disconnect → SPA auto-reconnect → …). The flag is reset on each
    // successful connect.
    let authErrored = false;

    pluginsSocket.on('connect', () => {
      useStore.getState().setPluginsSocket(pluginsSocket);
    });

    settingSocket.on('connect', () => {
      authErrored = false;
      useStore.getState().setSettingsSocket(settingSocket);
      useStore.getState().setShowLoading(false)
      settingSocket.emit('load');
      console.log('connected');
    });

    settingSocket.on('disconnect', (reason) => {
      useStore.getState().setShowLoading(true)
      if (reason === 'io server disconnect' && !authErrored) settingSocket.connect();
    });

    settingSocket.on('settings', (settings: any) => {
      if (settings && typeof settings.flags === 'object' && settings.flags) {
        useStore.getState().setGdprAuthorErasureEnabled(
            !!settings.flags.gdprAuthorErasure);
        if (typeof settings.flags.updatesTier === 'string') {
          useStore.getState().setUpdatesTier(settings.flags.updatesTier);
        }
        if (typeof settings.flags.securityContactConfigured === 'boolean') {
          useStore.getState().setSecurityContactConfigured(
              settings.flags.securityContactConfigured);
          useStore.getState().setSecurityContactRejected(
              rejectionCodes(settings.flags.securityContactRejected));
        }
        if (typeof settings.flags.adminEmailConfigured === 'boolean') {
          useStore.getState().setAdminEmailConfigured(
              settings.flags.adminEmailConfigured);
        }
        if (typeof settings.flags.mailConfigured === 'boolean') {
          useStore.getState().setMailConfigured(settings.flags.mailConfigured);
        }
      }
      if (settings.results === 'NOT_ALLOWED') {
        console.log('Not allowed to view settings.json')
        useStore.getState().setResolved(null);
        return;
      }
      if (isJSONClean(settings.results)) setSettings(settings.results);
      else alert(t('admin_settings.invalid_json'));
      // The resolved field is optional — old servers won't send it,
      // and the SPA degrades to today's behaviour when it's null.
      useStore.getState().setResolved(settings.resolved ?? null);
      useStore.getState().setShowLoading(false);
    });

    // Sent by the server on connect and again after a settings reload, so the
    // security-contact notice follows the configuration without a reconnect.
    settingSocket.on('securityContactConfigured', (payload: any) => {
      if (typeof payload?.configured === 'boolean') {
        useStore.getState().setSecurityContactConfigured(payload.configured);
        // Absent when nothing was rejected.
        useStore.getState().setSecurityContactRejected(rejectionCodes(payload.rejected));
      }
    });

    // Same for the admin-email prompt (issue #8791): sent on connect and
    // again after a settings reload.
    settingSocket.on('adminNotificationConfigured', (payload: any) => {
      if (typeof payload?.adminEmailConfigured === 'boolean') {
        useStore.getState().setAdminEmailConfigured(payload.adminEmailConfigured);
      }
      if (typeof payload?.mailConfigured === 'boolean') {
        useStore.getState().setMailConfigured(payload.mailConfigured);
      }
    });

    // Sent by the server on every connect, even when settings.json can't be
    // read. The update banner and page wait for it (issue #8573).
    settingSocket.on('updatesTier', (tier: unknown) => {
      if (typeof tier === 'string') useStore.getState().setUpdatesTier(tier);
    });

    settingSocket.on('saveprogress', (status: string, payload?: {message?: string}) => {
      const {setToastState} = useStore.getState();
      if (status === 'saved') {
        setToastState({open: true, title: t('admin_settings.toast.saved'), success: true});
      } else {
        const detail = payload?.message ?? '';
        setToastState({open: true, title: t('admin_settings.toast.save_failed') + (detail ? ` (${detail})` : ''), success: false});
      }
    });

    // The server rejects admin sockets opened from a page on another origin.
    // socket.io does not retry after a middleware rejection, so without this
    // the SPA would sit on the loading screen.
    const onConnectError = (err: Error & {data?: {code?: string}}) => {
      if (err?.data?.code !== 'origin_not_allowed') return;
      authErrored = true;
      useStore.getState().setToastState({
        open: true,
        title: t(notAdmin ? 'admin_settings.toast.auth_error' : 'admin_settings.toast.origin_rejected'),
        success: false,
      });
      useStore.getState().setShowLoading(false);
      if (notAdmin) navigate('/login');
    };
    settingSocket.on('connect_error', onConnectError);
    pluginsSocket.on('connect_error', onConnectError);

    // Backend emits this when the connecting socket does not have an
    // admin session. Previously the server just dropped silently, so the
    // SPA would sit on a loading screen with no clue. Surface it AND
    // suppress the automatic reconnect — without this flag the SPA would
    // immediately reconnect to a socket that will reject it again.
    settingSocket.on('admin_auth_error', (payload?: {message?: string}) => {
      authErrored = true;
      const {setToastState} = useStore.getState();
      setToastState({
        open: true,
        title: payload?.message || t('admin_settings.toast.auth_error'),
        success: false,
      });
      useStore.getState().setShowLoading(false);
    })

    return () => {
      settingSocket.disconnect();
      pluginsSocket.disconnect()
    }
  }, []);

  const closeOnMobile = () => {
    if (window.innerWidth < 768) setSidebarOpen(false)
  }

  return (
    <div id="wrapper" className={sidebarOpen ? '' : 'closed'}>
      <LoadingScreen/>
      <div className="menu">
        <div className="inner-menu">
          <div className="sidebar-top">
            <button
              className="sidebar-burger"
              onClick={() => setSidebarOpen(!sidebarOpen)}
              aria-label={t('admin.toggle_sidebar')}
            >
              <LucideMenu size={20}/>
            </button>
            {sidebarOpen && (
              <div className="sidebar-brand">
                <div className="sidebar-brand-mark"><Crown size={20} strokeWidth={1.8}/></div>
                <span className="sidebar-brand-name">Etherpad</span>
              </div>
            )}
          </div>

          <nav className="sidebar-nav" onClick={closeOnMobile}>
            <NavLink
              to="/plugins"
              className={({isActive}) => `sidebar-nav-item${isActive ? ' is-active' : ''}`}
              title={sidebarOpen ? undefined : t('admin_plugins')}
            >
              <span className="sidebar-nav-icon"><Cable size={18}/></span>
              {sidebarOpen && <span className="sidebar-nav-label"><Trans i18nKey="admin_plugins"/></span>}
            </NavLink>
            <NavLink
              to="/settings"
              className={({isActive}) => `sidebar-nav-item${isActive ? ' is-active' : ''}`}
              title={sidebarOpen ? undefined : t('admin_settings')}
            >
              <span className="sidebar-nav-icon"><Wrench size={18}/></span>
              {sidebarOpen && <span className="sidebar-nav-label"><Trans i18nKey="admin_settings"/></span>}
            </NavLink>
            <NavLink
              to="/help"
              className={({isActive}) => `sidebar-nav-item${isActive ? ' is-active' : ''}`}
              title={sidebarOpen ? undefined : t('admin_plugins_info')}
            >
              <span className="sidebar-nav-icon"><Construction size={18}/></span>
              {sidebarOpen && <span className="sidebar-nav-label"><Trans i18nKey="admin_plugins_info"/></span>}
            </NavLink>
            <NavLink
              to="/pads"
              className={({isActive}) => `sidebar-nav-item${isActive ? ' is-active' : ''}`}
              title={sidebarOpen ? undefined : undefined}
            >
              <span className="sidebar-nav-icon"><NotepadText size={18}/></span>
              {sidebarOpen && <span className="sidebar-nav-label"><Trans i18nKey="ep_admin_pads:ep_adminpads2_manage-pads"/></span>}
            </NavLink>
            {erasureEnabled && (
              <NavLink
                to="/authors"
                className={({isActive}) => `sidebar-nav-item${isActive ? ' is-active' : ''}`}
                title={sidebarOpen ? undefined : t('ep_admin_authors:title', {ns: 'ep_admin_authors'})}
              >
                <span className="sidebar-nav-icon"><Users size={18}/></span>
                {sidebarOpen && <span className="sidebar-nav-label"><Trans i18nKey="ep_admin_authors:title" ns="ep_admin_authors"/></span>}
              </NavLink>
            )}
            <NavLink
              to="/shout"
              className={({isActive}) => `sidebar-nav-item${isActive ? ' is-active' : ''}`}
              title={sidebarOpen ? undefined : t('admin.shout')}
            >
              <span className="sidebar-nav-icon"><PhoneCall size={18}/></span>
              {sidebarOpen && <span className="sidebar-nav-label"><Trans i18nKey="admin.shout"/></span>}
            </NavLink>
            <NavLink
              to="/update"
              className={({isActive}) => `sidebar-nav-item${isActive ? ' is-active' : ''}`}
              title={sidebarOpen ? undefined : t('update.page.title')}
            >
              <span className="sidebar-nav-icon"><Bell size={18}/></span>
              {sidebarOpen && <span className="sidebar-nav-label"><Trans i18nKey="update.page.title"/></span>}
            </NavLink>
            <button
              type="button"
              className="sidebar-logout"
              onClick={logout}
              title={sidebarOpen ? undefined : t('admin.logout')}
              aria-label={sidebarOpen ? undefined : t('admin.logout')}
            >
              <span className="sidebar-nav-icon"><LogOut size={18}/></span>
              {sidebarOpen && <span className="sidebar-nav-label"><Trans i18nKey="admin.logout"/></span>}
            </button>
          </nav>

          {sidebarOpen && (
            <div className="sidebar-footer">
              <div className="sidebar-footer-row">
                <span className="sidebar-status-dot"/>
                <span>{version ? `v${version}` : 'Etherpad'}</span>
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="innerwrapper">
        <UpdateBanner/>
        <Outlet/>
      </div>
    </div>
  )
}

export default App
