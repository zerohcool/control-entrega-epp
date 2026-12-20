import React, { createContext, useContext, useState, useEffect, useRef } from 'react';
import { dbService } from '../services/dbService';
import type { EPPItem, Worker, Delivery, DeliveryWithDetails, Supplier, StockReplenishment, HistoryLog, AdminUser } from '../models/types';

export type ViewType = 'login' | 'worker-profile' | 'catalog' | 'worker-search' | 'admin-dashboard' | 'reports';

export interface CartItem {
  item: EPPItem;
  quantity: number;
}

export interface UserSession {
  role: 'admin' | 'worker';
  workerId?: string; // If worker role
  username?: string; // If admin role
}

export interface AlertNotification {
  message: string;
  type: 'success' | 'error' | 'warning';
}

export interface CurrentUserInfo {
  fullName: string;
  initials: string;
  role: string;
  email?: string;
}

interface AppContextType {
  user: UserSession | null;
  currentUserInfo: CurrentUserInfo;
  pendingDeliveriesCount: number;
  activeView: ViewType;
  selectedWorkerId: string | null;
  cart: CartItem[];
  alert: AlertNotification | null;
  workers: Worker[];
  eppItems: EPPItem[];
  deliveries: DeliveryWithDetails[];
  loginAsAdmin: (username: string, password_hash: string) => boolean;
  loginAsWorker: (rut: string) => boolean;
  logout: () => void;
  navigate: (view: ViewType, workerId?: string | null, targetReportsTab?: 'dashboard' | 'logs') => void;
  reportsTab: 'dashboard' | 'logs';
  setReportsTab: (tab: 'dashboard' | 'logs') => void;
  addToCart: (item: EPPItem, quantity: number) => void;
  removeFromCart: (itemId: string) => void;
  updateCartQuantity: (itemId: string, quantity: number) => void;
  clearCart: () => void;
  submitCartRequest: (notes?: string, signature?: string) => boolean;
  setAlert: (message: string, type: 'success' | 'error' | 'warning', duration?: number) => void;
  refreshData: (options?: { scope?: 'all' | 'auth' | 'dynamic' | 'catalog' | 'people' | 'admins'; force?: boolean }) => Promise<void>;
  approveRequest: (deliveryId: string) => void;
  approveMultipleRequests: (deliveryIds: string[]) => Promise<{
    approvedCount: number;
    failedCount: number;
    failedItems: { id: string; eppName: string; reason: string }[];
  }>;
  rejectRequest: (deliveryId: string) => void;
  quickAddStock: (sku: string, quantity: number) => boolean;
  isMobileMenuOpen: boolean;
  setIsMobileMenuOpen: (open: boolean) => void;
  isCartOpen: boolean;
  setIsCartOpen: (open: boolean) => void;
  suppliers: Supplier[];
  historyLogs: HistoryLog[];
  registerWorker: (workerData: Omit<Worker, 'id' | 'created_at' | 'status'>) => void;
  registerSupplier: (supplierData: Omit<Supplier, 'id' | 'created_at'>) => void;
  registerStockReplenishment: (replenishmentData: Omit<StockReplenishment, 'id' | 'created_at'>) => void;
  updateWorker: (worker: Worker) => void;
  deleteWorker: (id: string) => void;
  updateSupplier: (supplier: Supplier) => void;
  updateEPPItem: (item: EPPItem) => void;
  registerEPPItem: (itemData: Omit<EPPItem, 'id' | 'created_at'>) => void;
  isSubmittingRequest: boolean;
  submissionProgress: number;
  admins: AdminUser[];
  registerAdmin: (adminData: Omit<AdminUser, 'id' | 'created_at'>) => void;
  updateAdmin: (admin: AdminUser) => void;
  deleteAdmin: (id: string) => void;
  deleteHistoryRecord: (id: string, type: 'Entrega' | 'Rechazo' | 'Ingreso') => Promise<boolean>;
}

const AppContext = createContext<AppContextType | undefined>(undefined);

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<UserSession | null>(() => {
    try {
      const saved = localStorage.getItem('epp_user_session');
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  });
  const [activeView, setActiveView] = useState<ViewType>(() => {
    try {
      const saved = localStorage.getItem('epp_user_session');
      if (saved) {
        const parsed = JSON.parse(saved);
        return parsed.role === 'admin' ? 'reports' : 'worker-profile';
      }
      return 'login';
    } catch {
      return 'login';
    }
  });
  const [selectedWorkerId, setSelectedWorkerId] = useState<string | null>(() => {
    try {
      const saved = localStorage.getItem('epp_user_session');
      if (saved) {
        const parsed = JSON.parse(saved);
        return parsed.workerId || null;
      }
      return null;
    } catch {
      return null;
    }
  });
  const [cart, setCart] = useState<CartItem[]>([]);
  const [alertNotification, setAlertNotification] = useState<AlertNotification | null>(null);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [isCartOpen, setIsCartOpen] = useState(false);
  const [reportsTab, setReportsTab] = useState<'dashboard' | 'logs'>('dashboard');

  // Request Submission loaders
  const [isSubmittingRequest, setIsSubmittingRequest] = useState(false);
  const [submissionProgress, setSubmissionProgress] = useState(10);

  // Live state mirroring dbService
  const [workers, setWorkers] = useState<Worker[]>([]);
  const [eppItems, setEppItems] = useState<EPPItem[]>([]);
  const [deliveries, setDeliveries] = useState<DeliveryWithDetails[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [historyLogs, setHistoryLogs] = useState<HistoryLog[]>([]);
  const [admins, setAdmins] = useState<AdminUser[]>([]);

  // Cache & concurrency refs to avoid duplicate traffic, race conditions, and Base64 re-downloads
  const workersRef = useRef<Worker[]>([]);
  const eppItemsRef = useRef<EPPItem[]>([]);
  const suppliersRef = useRef<Supplier[]>([]);
  const rawDeliveriesRef = useRef<Delivery[]>([]);
  const rawReplenishmentsRef = useRef<StockReplenishment[]>([]);
  const lastStaticLoadRef = useRef<number>(0);
  const lastAuthLoadRef = useRef<number>(0);
  const lastDynamicLoadRef = useRef<number>(0);
  const refreshSeqRef = useRef<number>(0);
  const inFlightInitialRef = useRef<Promise<void> | null>(null);
  const inFlightAuthRef = useRef<Promise<void> | null>(null);

  const STATIC_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes for heavy catalog/reference tables
  const DYNAMIC_COOLDOWN_MS = 1500; // Dedup rapid navigation clicks

  // Load data from Supabase with scoped fetching, TTL cache, race protection, and non-destructive error handling
  const refreshData = async (options?: { scope?: 'all' | 'auth' | 'dynamic' | 'catalog' | 'people' | 'admins'; force?: boolean }) => {
    const scope = options?.scope ?? 'all';
    const force = options?.force ?? (scope === 'all');
    const now = Date.now();

    // Prevent redundant rapid dynamic refreshes (e.g. submit + immediate navigate)
    if (!force && scope === 'dynamic' && now - lastDynamicLoadRef.current < DYNAMIC_COOLDOWN_MS && lastStaticLoadRef.current > 0) {
      return;
    }

    const needsStaticBootstrap = lastStaticLoadRef.current === 0 || (now - lastStaticLoadRef.current > STATIC_CACHE_TTL_MS);
    const effectiveScope = (scope === 'dynamic' && needsStaticBootstrap) ? 'all' : scope;

    // Coalesce duplicate auth/initial loads (e.g. React StrictMode double mount)
    if (effectiveScope === 'auth') {
      if (!force && lastAuthLoadRef.current > 0 && now - lastAuthLoadRef.current < STATIC_CACHE_TTL_MS) {
        return;
      }
      if (inFlightAuthRef.current) {
        return inFlightAuthRef.current;
      }
    }
    if (effectiveScope === 'all' && lastStaticLoadRef.current === 0 && inFlightInitialRef.current) {
      return inFlightInitialRef.current;
    }

    const seq = ++refreshSeqRef.current;

    const run = (async () => {
      try {
        if (effectiveScope === 'auth') {
          // Login screen only needs workers (RUT autocomplete) and admins (credentials check) - 0 KB of images/deliveries
          const [workersList, adminsList] = await Promise.all([
            dbService.getWorkers(),
            dbService.getAdmins()
          ]);

          if (seq !== refreshSeqRef.current) return;

          workersRef.current = workersList;
          lastAuthLoadRef.current = Date.now();
          setWorkers(workersList);
          setAdmins(adminsList);
          return;
        }

        if (effectiveScope === 'all') {
          const authFresh = lastAuthLoadRef.current > 0 && (Date.now() - lastAuthLoadRef.current < STATIC_CACHE_TTL_MS) && workersRef.current.length > 0;
          const [workersList, eppItemsList, rawDeliveries, suppliersList, rawReplenishments, adminsList] = await Promise.all([
            authFresh ? Promise.resolve(workersRef.current) : dbService.getWorkers(),
            dbService.getEPPItems(),
            dbService.getDeliveries(),
            dbService.getSuppliers(),
            dbService.getStockReplenishments(),
            authFresh ? Promise.resolve(null) : dbService.getAdmins()
          ]);

          if (seq !== refreshSeqRef.current) return;

          workersRef.current = workersList;
          eppItemsRef.current = eppItemsList;
          suppliersRef.current = suppliersList;
          rawDeliveriesRef.current = rawDeliveries;
          rawReplenishmentsRef.current = rawReplenishments;
          lastStaticLoadRef.current = Date.now();
          lastAuthLoadRef.current = Date.now();
          lastDynamicLoadRef.current = Date.now();

          const hydratedDeliveries = dbService.hydrateDeliveries(rawDeliveries, workersList, eppItemsList);
          const hydratedReplenishments = dbService.hydrateReplenishments(rawReplenishments, eppItemsList, suppliersList);
          const historyLogsList = dbService.calculateHistoryLogsLocal(hydratedDeliveries, hydratedReplenishments);

          setWorkers(workersList);
          setEppItems(eppItemsList);
          setDeliveries(hydratedDeliveries);
          setSuppliers(suppliersList);
          setHistoryLogs(historyLogsList);
          if (adminsList) setAdmins(adminsList);
          return;
        }

        if (effectiveScope === 'dynamic') {
          // Ultra-lightweight refresh: NO Base64 signatures, NO Base64 product images, NO workers/suppliers/admins re-download
          const [rawDeliveries, rawReplenishments, stockUpdates] = await Promise.all([
            dbService.getDeliveries(),
            dbService.getStockReplenishments(),
            dbService.getEPPItemStocks()
          ]);

          if (seq !== refreshSeqRef.current) return;

          // Merge fresh stock numbers into cached eppItems
          const stockMap = new Map(stockUpdates.map(s => [s.id, s]));
          let nextEppItems = eppItemsRef.current.map(item => {
            const fresh = stockMap.get(item.id);
            return fresh
              ? { ...item, stock: fresh.stock, min_stock: fresh.min_stock, max_stock: fresh.max_stock, price: fresh.price }
              : item;
          });

          // Auto-sync missing reference entities if another user created a new worker, product, or supplier
          const knownWorkerIds = new Set(workersRef.current.map(w => w.id));
          const knownEppIds = new Set(nextEppItems.map(i => i.id));
          const knownSupplierIds = new Set(suppliersRef.current.map(s => s.id));

          const hasUnknownWorker = rawDeliveries.some(d => !knownWorkerIds.has(d.worker_id));
          const hasUnknownEpp =
            rawDeliveries.some(d => !knownEppIds.has(d.epp_id)) ||
            rawReplenishments.some(r => !knownEppIds.has(r.epp_id)) ||
            stockUpdates.length !== nextEppItems.length;
          const hasUnknownSupplier = rawReplenishments.some(r => !knownSupplierIds.has(r.supplier_id));

          let nextWorkers = workersRef.current;
          let nextSuppliers = suppliersRef.current;

          if (hasUnknownWorker || hasUnknownEpp || hasUnknownSupplier) {
            const [freshWorkers, freshEpps, freshSuppliers] = await Promise.all([
              hasUnknownWorker ? dbService.getWorkers() : Promise.resolve(null),
              hasUnknownEpp ? dbService.getEPPItems() : Promise.resolve(null),
              hasUnknownSupplier ? dbService.getSuppliers() : Promise.resolve(null)
            ]);
            if (seq !== refreshSeqRef.current) return;
            if (freshWorkers) {
              nextWorkers = freshWorkers;
              workersRef.current = freshWorkers;
              setWorkers(freshWorkers);
            }
            if (freshEpps) {
              nextEppItems = freshEpps;
            }
            if (freshSuppliers) {
              nextSuppliers = freshSuppliers;
              suppliersRef.current = freshSuppliers;
              setSuppliers(freshSuppliers);
            }
          }

          eppItemsRef.current = nextEppItems;
          rawDeliveriesRef.current = rawDeliveries;
          rawReplenishmentsRef.current = rawReplenishments;
          lastDynamicLoadRef.current = Date.now();

          const hydratedDeliveries = dbService.hydrateDeliveries(rawDeliveries, nextWorkers, nextEppItems);
          const hydratedReplenishments = dbService.hydrateReplenishments(rawReplenishments, nextEppItems, nextSuppliers);
          const historyLogsList = dbService.calculateHistoryLogsLocal(hydratedDeliveries, hydratedReplenishments);

          setEppItems(nextEppItems);
          setDeliveries(hydratedDeliveries);
          setHistoryLogs(historyLogsList);
          return;
        }

        if (effectiveScope === 'catalog') {
          const eppItemsList = await dbService.getEPPItems();
          if (seq !== refreshSeqRef.current) return;
          eppItemsRef.current = eppItemsList;
          const hydratedDeliveries = dbService.hydrateDeliveries(rawDeliveriesRef.current, workersRef.current, eppItemsList);
          const hydratedReplenishments = dbService.hydrateReplenishments(rawReplenishmentsRef.current, eppItemsList, suppliersRef.current);
          setEppItems(eppItemsList);
          setDeliveries(hydratedDeliveries);
          setHistoryLogs(dbService.calculateHistoryLogsLocal(hydratedDeliveries, hydratedReplenishments));
          return;
        }

        if (effectiveScope === 'people') {
          const [workersList, suppliersList] = await Promise.all([
            dbService.getWorkers(),
            dbService.getSuppliers()
          ]);
          if (seq !== refreshSeqRef.current) return;
          workersRef.current = workersList;
          suppliersRef.current = suppliersList;
          const hydratedDeliveries = dbService.hydrateDeliveries(rawDeliveriesRef.current, workersList, eppItemsRef.current);
          const hydratedReplenishments = dbService.hydrateReplenishments(rawReplenishmentsRef.current, eppItemsRef.current, suppliersList);
          setWorkers(workersList);
          setSuppliers(suppliersList);
          setDeliveries(hydratedDeliveries);
          setHistoryLogs(dbService.calculateHistoryLogsLocal(hydratedDeliveries, hydratedReplenishments));
          return;
        }

        if (effectiveScope === 'admins') {
          const adminsList = await dbService.getAdmins();
          if (seq !== refreshSeqRef.current) return;
          setAdmins(adminsList);
        }
      } catch (err) {
        console.error('Error al recargar datos de Supabase (se mantienen los datos actuales):', err);
      }
    })();

    if (effectiveScope === 'auth') {
      inFlightAuthRef.current = run;
      run.finally(() => {
        if (inFlightAuthRef.current === run) {
          inFlightAuthRef.current = null;
        }
      });
    } else if (effectiveScope === 'all' && lastStaticLoadRef.current === 0) {
      inFlightInitialRef.current = run;
      run.finally(() => {
        if (inFlightInitialRef.current === run) {
          inFlightInitialRef.current = null;
        }
      });
    }

    return run;
  };

  useEffect(() => {
    if (user) {
      refreshData({ scope: lastStaticLoadRef.current === 0 ? 'all' : 'dynamic', force: true });
    } else {
      refreshData({ scope: 'auth', force: false });
    }
  }, [user]);

  useEffect(() => {
    try {
      if (user) {
        localStorage.setItem('epp_user_session', JSON.stringify(user));
      } else {
        localStorage.removeItem('epp_user_session');
      }
    } catch (e) {
      console.error('Error saving session', e);
    }
  }, [user]);

  const pendingDeliveriesCount = deliveries.filter(d => d.status === 'Pendiente').length;

  const currentUserInfo: CurrentUserInfo = React.useMemo(() => {
    // A. If logged in as worker, look up worker and their specific cargo
    if (user?.role === 'worker') {
      const worker = workers.find(w => w.id === user.workerId);
      if (worker) {
        const fName = worker.first_name || '';
        const lName = worker.last_name || '';
        const initials = `${fName[0] || ''}${lName[0] || ''}`.toUpperCase() || 'TR';
        return {
          fullName: `${fName} ${lName}`.trim() || 'Trabajador',
          initials,
          role: worker.cargo || 'Colaborador',
          email: worker.email
        };
      }
    }

    // B. If logged in as admin (or custom user), query database for the worker record to retrieve their real cargo
    if (user?.role === 'admin') {
      const admin = admins.find(a => a.username.toLowerCase() === user.username?.toLowerCase());
      
      let matchedWorker: Worker | undefined = undefined;

      // 1. Search worker by admin email
      if (admin?.email) {
        matchedWorker = workers.find(w => w.email && w.email.toLowerCase().trim() === admin.email.toLowerCase().trim());
      }

      // 2. Search worker by first and last name
      if (!matchedWorker && admin?.first_name && admin?.last_name) {
        const adminFullName = `${admin.first_name} ${admin.last_name}`.toLowerCase().trim();
        matchedWorker = workers.find(w => `${w.first_name} ${w.last_name}`.toLowerCase().trim() === adminFullName);
      }

      // 3. Search worker by username if it matches RUT or email
      if (!matchedWorker && user.username) {
        const cleanUser = user.username.replace(/[\.-]/g, '').toLowerCase().trim();
        matchedWorker = workers.find(w => 
          w.rut.replace(/[\.-]/g, '').toLowerCase().trim() === cleanUser ||
          w.email.toLowerCase().trim() === cleanUser
        );
      }

      // 4. Special check for default admin username 'admin' -> Andrés Alquinta
      if (!matchedWorker && (user.username?.toLowerCase() === 'admin' || admin?.username?.toLowerCase() === 'admin')) {
        matchedWorker = workers.find(w => 
          w.first_name.toLowerCase().includes('andrés') || 
          w.first_name.toLowerCase().includes('andres') ||
          w.last_name.toLowerCase().includes('alquinta')
        );
      }

      // If matching worker found in DB, pull their official cargo
      if (matchedWorker) {
        const fName = matchedWorker.first_name || '';
        const lName = matchedWorker.last_name || '';
        const initials = `${fName[0] || ''}${lName[0] || ''}`.toUpperCase() || 'TR';
        return {
          fullName: `${fName} ${lName}`.trim(),
          initials,
          role: matchedWorker.cargo || 'Colaborador',
          email: matchedWorker.email
        };
      }

      // Fallback for admin users without an explicit worker entry
      if (admin) {
        let fName = admin.first_name || '';
        let lName = admin.last_name || '';
        if (fName.toLowerCase() === 'administrador' && lName.toLowerCase() === 'principal') {
          fName = 'Andrés';
          lName = 'Alquinta';
        }
        const initials = `${fName[0] || ''}${lName[0] || ''}`.toUpperCase() || 'AA';
        return {
          fullName: `${fName} ${lName}`.trim() || 'Andrés Alquinta',
          initials,
          role: admin.username.toLowerCase() === 'admin' ? 'Encargado Administrativo' : 'Administrador',
          email: admin.email
        };
      }

      return {
        fullName: user.username?.toLowerCase() === 'admin' ? 'Andrés Alquinta' : user.username || 'Andrés Alquinta',
        initials: user.username?.toLowerCase() === 'admin' ? 'AA' : (user.username?.slice(0, 2) || 'AA').toUpperCase(),
        role: user.username?.toLowerCase() === 'admin' ? 'Encargado Administrativo' : 'Administrador'
      };
    }

    return {
      fullName: 'Usuario',
      initials: 'US',
      role: 'Usuario'
    };
  }, [user, admins, workers]);

  const setAlert = (message: string, type: 'success' | 'error' | 'warning', duration = 2000) => {
    setAlertNotification({ message, type });
    setTimeout(() => {
      setAlertNotification(null);
    }, duration);
  };

  // Synchronous checks against the loaded local React states for high speed interactions
  const loginAsAdmin = (username: string, password_hash: string): boolean => {
    const admin = admins.find(a => 
      a.username.toLowerCase().trim() === username.toLowerCase().trim() &&
      a.password_hash === password_hash
    );
    if (admin) {
      const session: UserSession = { role: 'admin', username: admin.username };
      setUser(session);
      setActiveView('admin-dashboard');
      setAlert(`Sesión iniciada como ${admin.first_name} ${admin.last_name}`, 'success');
      return true;
    }
    setAlert('Credenciales incorrectas o usuario no registrado', 'error');
    return false;
  };

  const loginAsWorker = (rut: string): boolean => {
    const cleanRut = rut.replace(/[\.-]/g, '').trim().toLowerCase();
    const worker = workers.find(w => w.rut.replace(/[\.-]/g, '').trim().toLowerCase() === cleanRut);
    if (worker) {
      if (worker.status !== 'Activo') {
        setAlert('El trabajador se encuentra inactivo en el sistema', 'error');
        return false;
      }
      const session: UserSession = { role: 'worker', workerId: worker.id };
      setUser(session);
      setSelectedWorkerId(worker.id);
      setActiveView('worker-profile');
      setAlert(`Bienvenido(a), ${worker.first_name} ${worker.last_name}`, 'success');
      return true;
    }
    setAlert('No se encontró ningún trabajador registrado con ese RUT', 'error');
    return false;
  };

  const logout = () => {
    setUser(null);
    setSelectedWorkerId(null);
    setCart([]);
    setActiveView('login');
    setAlert('Sesión cerrada con éxito', 'success');
  };

  const navigate = (view: ViewType, workerId?: string | null, targetReportsTab?: 'dashboard' | 'logs') => {
    // Security Guard: Prevent workers from navigating to administrative views
    if (user?.role === 'worker' && view !== 'catalog' && view !== 'worker-profile' && view !== 'login') {
      setActiveView('worker-profile');
      if (user.workerId) setSelectedWorkerId(user.workerId);
      setIsMobileMenuOpen(false);
      return;
    }

    setActiveView(view);
    if (workerId !== undefined) {
      setSelectedWorkerId(workerId);
    }
    if (targetReportsTab !== undefined) {
      setReportsTab(targetReportsTab);
    }
    setIsMobileMenuOpen(false); // Close menu on navigation
    // Lightweight DB sync on section change (avoids re-downloading images/signatures)
    refreshData({ scope: 'dynamic' });
  };

  const addToCart = (item: EPPItem, quantity: number) => {
    setCart(prev => {
      const existing = prev.find(i => i.item.id === item.id);
      if (existing) {
        return prev.map(i => i.item.id === item.id ? { ...i, quantity: i.quantity + quantity } : i);
      }
      return [...prev, { item, quantity }];
    });
    setAlert(`${item.name} agregado a la solicitud`, 'success');
  };

  const removeFromCart = (itemId: string) => {
    setCart(prev => prev.filter(i => i.item.id !== itemId));
    setAlert('Artículo removido de la solicitud', 'warning');
  };

  const updateCartQuantity = (itemId: string, quantity: number) => {
    if (quantity <= 0) {
      removeFromCart(itemId);
      return;
    }
    setCart(prev => prev.map(i => i.item.id === itemId ? { ...i, quantity } : i));
  };

  const clearCart = () => {
    setCart([]);
  };

  const submitCartRequest = (notes = '', signature = ''): boolean => {
    if (cart.length === 0) {
      setAlert('La solicitud está vacía', 'error');
      return false;
    }

    const targetWorkerId = user?.role === 'worker' ? user.workerId : selectedWorkerId;
    if (!targetWorkerId) {
      setAlert('No hay ningún trabajador seleccionado para la entrega', 'error');
      return false;
    }

    setIsSubmittingRequest(true);
    setSubmissionProgress(10);

    const startTime = Date.now();
    const duration = 1500; // 1.5 seconds

    const interval = setInterval(async () => {
      const elapsed = Date.now() - startTime;
      const progress = Math.min(100, 10 + Math.floor((elapsed / duration) * 90));
      
      setSubmissionProgress(progress);

      if (elapsed >= duration) {
        clearInterval(interval);
        
        try {
          const nextRequestNum = await dbService.generateNextRequestNumber();

          // Push all deliveries to Supabase in parallel
          await Promise.all(cart.map(cartItem => 
            dbService.createDelivery({
              worker_id: targetWorkerId,
              epp_id: cartItem.item.id,
              quantity: cartItem.quantity,
              status: 'Pendiente',
              delivered_at: null,
              notes: notes || (user?.role === 'admin' ? 'Ingresado por administrador' : 'Solicitado por el trabajador'),
              request_number: nextRequestNum,
              signature: signature || null
            })
          ));

          clearCart();
          await refreshData({ scope: 'dynamic', force: true });
          setIsSubmittingRequest(false);

          if (user?.role === 'admin') {
            setAlert('Solicitud de EPP creada con éxito', 'success');
            navigate('admin-dashboard');
          } else {
            setUser(null);
            setSelectedWorkerId(null);
            setActiveView('login');
            setAlert('Solicitud de EPP enviada al Administrador. Sesión cerrada.', 'success');
          }
        } catch (err) {
          console.error(err);
          setAlert('Error al enviar la solicitud a la base de datos', 'error');
          setIsSubmittingRequest(false);
        }
      }
    }, 50);

    return true;
  };

  const approveRequest = async (deliveryId: string) => {
    const success = await dbService.approveDelivery(deliveryId);
    if (success) {
      await refreshData({ scope: 'dynamic', force: true });
      setAlert('Solicitud aprobada y stock actualizado', 'success');
    } else {
      setAlert('Error al aprobar: Stock insuficiente', 'error');
    }
  };

  const approveMultipleRequests = async (deliveryIds: string[]) => {
    const result = await dbService.approveMultipleDeliveries(deliveryIds);
    await refreshData({ scope: 'dynamic', force: true });
    if (result.approvedCount > 0 && result.failedCount === 0) {
      setAlert(`Aprobación masiva exitosa: ${result.approvedCount} solicitudes fueron aprobadas y el stock fue actualizado.`, 'success', 5000);
    } else if (result.approvedCount > 0 && result.failedCount > 0) {
      setAlert(`Se aprobaron ${result.approvedCount} solicitudes. ${result.failedCount} no se pudieron aprobar por falta de stock.`, 'warning', 6000);
    } else {
      setAlert('No se pudo aprobar ninguna de las solicitudes seleccionadas por falta de stock.', 'error', 5000);
    }
    return result;
  };

  const rejectRequest = async (deliveryId: string) => {
    const success = await dbService.rejectDelivery(deliveryId);
    if (success) {
      await refreshData({ scope: 'dynamic', force: true });
      setAlert('Solicitud rechazada', 'warning');
    }
  };

  const quickAddStock = (sku: string, quantity: number): boolean => {
    // Keep quickAddStock signature synchronous. We invoke asynchronous operation in background
    dbService.addEPPItemStockBySku(sku, quantity).then((item) => {
      if (item) {
        refreshData({ scope: 'dynamic', force: true });
        setAlert(`Stock incrementado para ${item.name} (+${quantity})`, 'success');
      } else {
        setAlert(`No se encontró ningún artículo con SKU "${sku}"`, 'error');
      }
    }).catch(err => {
      console.error(err);
      setAlert('Error al reabastecer stock', 'error');
    });
    return true;
  };

  const registerWorker = async (workerData: Omit<Worker, 'id' | 'created_at' | 'status'>) => {
    const res = await dbService.createWorker(workerData);
    if (res) {
      await refreshData({ scope: 'people', force: true });
      setAlert(`Trabajador ${workerData.first_name} ${workerData.last_name} registrado con éxito`, 'success');
    } else {
      setAlert('Error al registrar colaborador', 'error');
    }
  };

  const registerSupplier = async (supplierData: Omit<Supplier, 'id' | 'created_at'>) => {
    const res = await dbService.createSupplier(supplierData);
    if (res) {
      await refreshData({ scope: 'people', force: true });
      setAlert(`Proveedor ${supplierData.name} registrado con éxito`, 'success');
    } else {
      setAlert('Error al registrar proveedor', 'error');
    }
  };

  const registerStockReplenishment = async (replenishmentData: Omit<StockReplenishment, 'id' | 'created_at'>) => {
    const res = await dbService.createStockReplenishment(replenishmentData);
    if (res) {
      await refreshData({ scope: 'dynamic', force: true });
      const item = eppItems.find(i => i.id === replenishmentData.epp_id);
      setAlert(`Ingreso de stock registrado con éxito para ${item?.name || 'EPP'}`, 'success');
    } else {
      setAlert('Error al registrar reabastecimiento', 'error');
    }
  };

  const updateWorker = async (worker: Worker) => {
    await dbService.updateWorker(worker);
    await refreshData({ scope: 'people', force: true });
    setAlert(`Colaborador ${worker.first_name} ${worker.last_name} actualizado con éxito`, 'success');
  };

  const deleteWorker = async (id: string) => {
    // Check if worker has any deliveries
    const workerDeliveries = deliveries.filter(d => d.worker_id === id);
    if (workerDeliveries.length > 0) {
      setAlert('No se puede eliminar el colaborador porque registra historial de entregas.', 'error');
      return;
    }

    const success = await dbService.deleteWorker(id);
    if (success) {
      await refreshData({ scope: 'people', force: true });
      setAlert('Colaborador eliminado con éxito', 'success');
    } else {
      setAlert('Error al eliminar colaborador', 'error');
    }
  };

  const updateSupplier = async (supplier: Supplier) => {
    await dbService.updateSupplier(supplier);
    await refreshData({ scope: 'people', force: true });
    setAlert(`Proveedor ${supplier.name} actualizado con éxito`, 'success');
  };

  const updateEPPItem = async (item: EPPItem) => {
    await dbService.updateEPPItem(item);
    await refreshData({ scope: 'catalog', force: true });
    setAlert(`Producto ${item.name} actualizado con éxito`, 'success');
  };

  const registerEPPItem = async (itemData: Omit<EPPItem, 'id' | 'created_at'>) => {
    const res = await dbService.createEPPItem(itemData);
    if (res) {
      await refreshData({ scope: 'catalog', force: true });
      setAlert(`Producto ${itemData.name} registrado con éxito`, 'success');
    } else {
      setAlert('Error al registrar producto', 'error');
    }
  };

  const registerAdmin = async (adminData: Omit<AdminUser, 'id' | 'created_at'>) => {
    const res = await dbService.createAdmin(adminData);
    if (res) {
      await refreshData({ scope: 'admins', force: true });
      setAlert(`Administrador ${adminData.username} registrado con éxito`, 'success');
    } else {
      setAlert('Error al registrar administrador', 'error');
    }
  };

  const updateAdmin = async (admin: AdminUser) => {
    await dbService.updateAdmin(admin);
    await refreshData({ scope: 'admins', force: true });
    setAlert(`Administrador ${admin.username} actualizado con éxito`, 'success');
  };

  const deleteAdmin = async (id: string) => {
    const success = await dbService.deleteAdmin(id);
    if (success) {
      await refreshData({ scope: 'admins', force: true });
      setAlert('Administrador eliminado con éxito', 'success');
    } else {
      setAlert('No se puede eliminar el único administrador del sistema', 'error');
    }
  };

  const deleteHistoryRecord = async (id: string, type: 'Entrega' | 'Rechazo' | 'Ingreso'): Promise<boolean> => {
    let success = false;
    if (type === 'Entrega' || type === 'Rechazo') {
      success = await dbService.deleteDelivery(id);
    } else if (type === 'Ingreso') {
      success = await dbService.deleteStockReplenishment(id);
    }
    
    if (success) {
      await refreshData({ scope: 'dynamic', force: true });
      setAlert('Registro del historial eliminado con éxito', 'success');
    } else {
      setAlert('Error al eliminar el registro del historial', 'error');
    }
    return success;
  };

  return (
    <AppContext.Provider value={{
      user,
      activeView,
      selectedWorkerId,
      cart,
      alert: alertNotification,
      workers,
      eppItems,
      deliveries,
      loginAsAdmin,
      loginAsWorker,
      logout,
      navigate,
      addToCart,
      removeFromCart,
      updateCartQuantity,
      clearCart,
      submitCartRequest,
      setAlert,
      refreshData,
      approveRequest,
      approveMultipleRequests,
      rejectRequest,
      quickAddStock,
      isMobileMenuOpen,
      setIsMobileMenuOpen,
      isCartOpen,
      setIsCartOpen,
      suppliers,
      historyLogs,
      registerWorker,
      registerSupplier,
      registerStockReplenishment,
      updateWorker,
      deleteWorker,
      updateSupplier,
      updateEPPItem,
      registerEPPItem,
      isSubmittingRequest,
      submissionProgress,
      admins,
      registerAdmin,
      updateAdmin,
      deleteAdmin,
      deleteHistoryRecord,
      reportsTab,
      setReportsTab,
      currentUserInfo,
      pendingDeliveriesCount
    }}>
      {children}
    </AppContext.Provider>
  );
};

export const useApp = () => {
  const context = useContext(AppContext);
  if (context === undefined) {
    throw new Error('useApp must be used within an AppProvider');
  }
  return context;
};
