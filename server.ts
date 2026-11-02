import express, { Request, Response, NextFunction } from 'express';
import path from 'path';
import crypto from 'crypto';
import dotenv from 'dotenv';
import { db } from './server/store.ts';
import {
  MenuItem,
  Order,
  OrderStatus,
  OrderItem,
  PaymentMethod,
  StaffRole,
  StaffUser,
  TableCommanda,
} from './src/types/index.ts';
import { calculateItemTotal, meetsMinimumOrder } from './src/utils/pricing.ts';
import { isStoreCurrentlyOpen } from './src/utils/time.ts';

dotenv.config();

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

app.use(express.json());

// In-memory simple token session storage for staff
const activeSessions: Map<string, { userId: string; role: StaffRole; name: string; username: string }> = new Map();

// Helper: authenticate staff token or allow open access to orders/tables panel
function authStaff(requiredRoles?: StaffRole[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization;
    const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;
    const session = token ? activeSessions.get(token) : null;

    // Admin-only protection: token and admin role required ONLY when 'admin' is the exclusively required role
    const isStrictlyAdmin =
      requiredRoles &&
      requiredRoles.includes('admin') &&
      !requiredRoles.includes('atendimento') &&
      !requiredRoles.includes('cozinha');

    if (isStrictlyAdmin) {
      if (!session || session.role !== 'admin') {
        return res.status(401).json({ error: 'Acesso restrito ao Administrador. Faça login com a senha do Admin.' });
      }
      (req as any).user = session;
      return next();
    }

    // For general order management, tables, commandas and kitchen, if authenticated use session, otherwise grant open staff access
    if (session) {
      (req as any).user = session;
    } else {
      (req as any).user = {
        userId: 'staff-pedidos',
        role: 'atendimento',
        name: 'Equipe de Pedidos',
        username: 'pedidos',
      };
    }

    next();
  };
}

// -------------------------------------------------------------
// PUBLIC ENDPOINTS
// -------------------------------------------------------------

// SSE Endpoint for real-time updates
app.get('/api/events', (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  // Send initial ping
  res.write(`event: connected\ndata: ${JSON.stringify({ time: new Date().toISOString() })}\n\n`);

  const unsubscribe = db.subscribeSSE((data) => {
    res.write(data);
  });

  req.on('close', () => {
    unsubscribe();
  });
});

// Get store public configuration
app.get('/api/config', (_req: Request, res: Response) => {
  const config = db.getConfig();
  const openStatus = isStoreCurrentlyOpen(config);
  res.json({
    ...config,
    isCurrentlyOpen: openStatus.isOpen,
    openReason: openStatus.reason,
  });
});

// Get public menu categories and active products
app.get('/api/menu', (_req: Request, res: Response) => {
  const categories = db.getCategories().filter((c) => c.active).sort((a, b) => a.order - b.order);
  const products = db.getProducts();
  const deliveryAreas = db.getDeliveryAreas().filter((a) => a.active);
  res.json({
    categories,
    products,
    deliveryAreas,
  });
});

// Track specific customer order by ID and private tracking token
app.get('/api/orders/:id/track', (req: Request, res: Response) => {
  const { id } = req.params;
  const token = req.query.token as string;

  const order = db.getOrders().find((o) => o.id === id);
  if (!order) {
    return res.status(404).json({ error: 'Pedido não encontrado.' });
  }

  // Security check: Customer MUST provide the tracking token generated at order time
  if (order.trackingToken !== token) {
    return res.status(403).json({ error: 'Acesso não autorizado para acompanhar este pedido.' });
  }

  // Do not expose other sensitive internal notes if any
  res.json({
    id: order.id,
    displayNumber: order.displayNumber,
    type: order.type,
    status: order.status,
    items: order.items,
    subtotalInCents: order.subtotalInCents,
    deliveryFeeInCents: order.deliveryFeeInCents,
    totalInCents: order.totalInCents,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    changeForInCents: order.changeForInCents,
    deliveryDetails: order.deliveryDetails,
    tableDetails: order.tableDetails,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    cancellationReason: order.cancellationReason,
  });
});

// Public customer submission of an order
app.post('/api/orders', (req: Request, res: Response) => {
  const config = db.getConfig();
  const openCheck = isStoreCurrentlyOpen(config);

  if (!openCheck.isOpen) {
    return res.status(400).json({
      error: `A lanchonete está fechada no momento: ${openCheck.reason || 'Consulte os horários de atendimento.'}`,
    });
  }

  const {
    type,
    items,
    paymentMethod,
    changeForInCents,
    deliveryDetails,
    tableDetails,
    notes,
  } = req.body;

  if (!type || !['delivery', 'mesa', 'balcao'].includes(type)) {
    return res.status(400).json({ error: 'Tipo de pedido inválido (delivery, mesa ou balcão).' });
  }

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'O pedido deve conter pelo menos um item.' });
  }

  if (!paymentMethod || !['pix', 'dinheiro', 'cartao_credito', 'cartao_debito'].includes(paymentMethod)) {
    return res.status(400).json({ error: 'Forma de pagamento inválida.' });
  }

  const allProducts = db.getProducts();
  const processedItems: OrderItem[] = [];
  let calculatedSubtotal = 0;

  for (const itemInput of items) {
    const product = allProducts.find((p) => p.id === itemInput.productId);
    if (!product) {
      return res.status(400).json({ error: `Produto não encontrado: ${itemInput.productId}` });
    }
    if (!product.available) {
      return res.status(400).json({ error: `O produto "${product.name}" está indisponível no momento.` });
    }

    const quantity = Math.max(1, parseInt(itemInput.quantity, 10) || 1);

    // Validate and snapshot variation
    let selectedVariation: { id: string; name: string; priceInCents: number } | undefined;
    let variationPrice: number | undefined;

    if (itemInput.selectedVariationId && product.variations) {
      const v = product.variations.find((v) => v.id === itemInput.selectedVariationId);
      if (v) {
        selectedVariation = { id: v.id, name: v.name, priceInCents: v.priceInCents };
        variationPrice = v.priceInCents;
      }
    }

    // Validate and snapshot addons
    const selectedAddons: OrderItem['selectedAddons'] = [];
    if (Array.isArray(itemInput.selectedAddonIds) && product.addonGroups) {
      for (const addonId of itemInput.selectedAddonIds) {
        for (const grp of product.addonGroups) {
          const matchedAddon = grp.addons.find((a) => a.id === addonId);
          if (matchedAddon) {
            selectedAddons.push({
              groupId: grp.id,
              groupName: grp.name,
              addonId: matchedAddon.id,
              addonName: matchedAddon.name,
              priceInCents: matchedAddon.priceInCents,
            });
          }
        }
      }
    }

    const removedIngredients = Array.isArray(itemInput.removedIngredients)
      ? itemInput.removedIngredients.filter((ing: string) => product.ingredients.includes(ing))
      : [];

    const itemTotal = calculateItemTotal(product.basePriceInCents, variationPrice, selectedAddons, quantity);
    const unitPrice = itemTotal / quantity;

    calculatedSubtotal += itemTotal;

    processedItems.push({
      id: `item-${crypto.randomUUID().slice(0, 8)}`,
      productId: product.id,
      productName: product.name,
      unitPriceInCents: unitPrice,
      quantity,
      selectedVariation,
      selectedAddons,
      removedIngredients,
      notes: typeof itemInput.notes === 'string' ? itemInput.notes.trim() : undefined,
      totalInCents: itemTotal,
    });
  }

  let deliveryFee = 0;

  if (type === 'delivery') {
    if (!deliveryDetails || !deliveryDetails.customerName || !deliveryDetails.customerPhone || !deliveryDetails.neighborhood || !deliveryDetails.street || !deliveryDetails.number) {
      return res.status(400).json({ error: 'Preencha todos os campos obrigatórios da entrega (nome, telefone, bairro, rua e número).' });
    }

    // Validate delivery neighborhood and fee from database
    const area = db.getDeliveryAreas().find((a) => a.neighborhood.toLowerCase() === deliveryDetails.neighborhood.trim().toLowerCase() && a.active);
    if (!area) {
      return res.status(400).json({
        error: `Não atendemos o bairro "${deliveryDetails.neighborhood}". Verifique a lista de bairros atendidos.`,
      });
    }

    // Validate minimum delivery order
    if (!meetsMinimumOrder(calculatedSubtotal, config.minDeliveryOrderInCents)) {
      return res.status(400).json({
        error: `O valor mínimo para entrega é de ${(config.minDeliveryOrderInCents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}. Adicione mais itens.`,
      });
    }

    deliveryFee = area.feeInCents;
  } else if (type === 'mesa') {
    if (!tableDetails || !tableDetails.tableNumber) {
      return res.status(400).json({ error: 'Informe o número da mesa para consumo no local.' });
    }
    const table = db.getTables().find((t) => t.number === tableDetails.tableNumber);
    if (!table) {
      return res.status(400).json({ error: `Mesa ${tableDetails.tableNumber} não encontrada no sistema.` });
    }
  }

  const grandTotal = calculatedSubtotal + deliveryFee;

  // Validate cash change
  let changeFor: number | undefined;
  if (paymentMethod === 'dinheiro' && changeForInCents) {
    const parsedChange = parseInt(changeForInCents, 10);
    if (parsedChange < grandTotal) {
      return res.status(400).json({
        error: 'O valor informado para troco é menor que o valor total do pedido.',
      });
    }
    changeFor = parsedChange;
  }

  const orderId = `ped-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const displayNumber = db.getNextOrderNumber();
  const trackingToken = crypto.randomBytes(16).toString('hex');
  const now = new Date().toISOString();

  let commandaId: string | undefined;

  // If table order, attach to or create active commanda
  if (type === 'mesa' && tableDetails) {
    const table = db.getTables().find((t) => t.number === tableDetails.tableNumber);
    if (table) {
      let commanda = db.getCommandas().find((c) => c.id === table.activeCommandaId && c.status !== 'fechada');
      if (!commanda) {
        commanda = {
          id: `cmd-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
          tableNumber: table.number,
          status: 'aberta',
          orderIds: [orderId],
          openedAt: now,
          payments: [],
        };
        db.getCommandas().push(commanda);
        table.activeCommandaId = commanda.id;
        table.status = 'ocupada';
      } else {
        commanda.orderIds.push(orderId);
      }
      commandaId = commanda.id;
    }
  }

  const newOrder: Order = {
    id: orderId,
    displayNumber,
    trackingToken,
    type,
    status: 'aguardando_confirmacao',
    items: processedItems,
    subtotalInCents: calculatedSubtotal,
    deliveryFeeInCents: deliveryFee,
    totalInCents: grandTotal,
    paymentMethod,
    paymentStatus: 'pendente',
    changeForInCents: changeFor,
    deliveryDetails: type === 'delivery' ? deliveryDetails : undefined,
    tableDetails: type === 'mesa' ? tableDetails : undefined,
    commandaId,
    notes: typeof notes === 'string' ? notes.trim() : undefined,
    createdAt: now,
    updatedAt: now,
  };

  db.getOrders().unshift(newOrder);
  db.save();

  // Broadcast real-time SSE event to all connected staff screens
  db.broadcast('order_created', {
    order: newOrder,
    message: `Novo pedido #${displayNumber} recebido!`,
  });

  if (commandaId) {
    db.broadcast('table_updated', {
      tableNumber: tableDetails?.tableNumber,
    });
  }

  res.status(201).json({
    orderId: newOrder.id,
    displayNumber: newOrder.displayNumber,
    trackingToken: newOrder.trackingToken,
    status: newOrder.status,
    totalInCents: newOrder.totalInCents,
  });
});

// -------------------------------------------------------------
// STAFF AUTHENTICATION ENDPOINTS
// -------------------------------------------------------------

app.post('/api/auth/login', (req: Request, res: Response) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({ error: 'Informe usuário e senha.' });
  }

  const user = db.getUsers().find((u) => u.username.toLowerCase() === username.trim().toLowerCase() && u.active);
  if (!user || !db.verifyPassword(user, password)) {
    return res.status(401).json({ error: 'Usuário ou senha incorretos.' });
  }

  const token = crypto.randomBytes(24).toString('hex');
  activeSessions.set(token, {
    userId: user.id,
    role: user.role,
    name: user.name,
    username: user.username,
  });

  res.json({
    token,
    user: {
      id: user.id,
      name: user.name,
      username: user.username,
      role: user.role,
    },
  });
});

app.get('/api/auth/me', authStaff(), (req: Request, res: Response) => {
  const session = (req as any).user;
  res.json({ user: session });
});

app.post('/api/auth/logout', (req: Request, res: Response) => {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.substring(7);
    activeSessions.delete(token);
  }
  res.json({ ok: true });
});

// -------------------------------------------------------------
// STAFF PROTECTED ENDPOINTS (ATENDIMENTO, COZINHA, ADMIN)
// -------------------------------------------------------------

// Get list of orders with filters
app.get('/api/staff/orders', authStaff(), (req: Request, res: Response) => {
  const role = (req as any).user.role as StaffRole;
  const statusFilter = req.query.status as string;
  const typeFilter = req.query.type as string;

  let orders = db.getOrders();

  // If user is Cozinha, only show confirmed, em_preparo and pronto orders,
  // without sensitive payment or complete address details
  if (role === 'cozinha') {
    orders = orders
      .filter((o) => ['confirmado', 'em_preparo', 'pronto'].includes(o.status))
      .map((o) => ({
        ...o,
        // sanitize kitchen view
        paymentMethod: undefined as any,
        paymentStatus: undefined as any,
        changeForInCents: undefined,
        deliveryDetails: o.deliveryDetails
          ? {
              customerName: o.deliveryDetails.customerName,
              customerPhone: '',
              neighborhood: o.deliveryDetails.neighborhood,
              street: '',
              number: '',
            }
          : undefined,
      }));
  }

  if (statusFilter && statusFilter !== 'todos') {
    orders = orders.filter((o) => o.status === statusFilter);
  }

  if (typeFilter && typeFilter !== 'todos') {
    orders = orders.filter((o) => o.type === typeFilter);
  }

  res.json({ orders });
});

// Update order status
app.patch('/api/staff/orders/:id/status', authStaff(), (req: Request, res: Response) => {
  const { id } = req.params;
  const { status, cancellationReason } = req.body as { status: OrderStatus; cancellationReason?: string };
  const user = (req as any).user;

  const validStatuses: OrderStatus[] = [
    'aguardando_confirmacao',
    'confirmado',
    'em_preparo',
    'pronto',
    'saiu_para_entrega',
    'entregue',
    'cancelado',
  ];

  if (!validStatuses.includes(status)) {
    return res.status(400).json({ error: 'Situação de pedido inválida.' });
  }

  const order = db.getOrders().find((o) => o.id === id);
  if (!order) {
    return res.status(404).json({ error: 'Pedido não encontrado.' });
  }

  // Role checks:
  // Kitchen can only mark 'em_preparo' or 'pronto'
  if (user.role === 'cozinha' && !['em_preparo', 'pronto'].includes(status)) {
    return res.status(403).json({ error: 'A cozinha só pode alterar para "Em Preparo" ou "Pronto".' });
  }

  if (status === 'cancelado' && !cancellationReason) {
    return res.status(400).json({ error: 'É obrigatório informar o motivo do cancelamento.' });
  }

  const now = new Date().toISOString();
  order.status = status;
  order.updatedAt = now;

  if (status === 'em_preparo' && !order.preparedAt) {
    order.preparedAt = now;
  }
  if (status === 'entregue') {
    order.completedAt = now;
    if (order.type !== 'mesa') {
      order.paymentStatus = 'pago'; // mark paid upon confirmed delivery handover
    }
  }
  if (status === 'cancelado') {
    order.cancellationReason = cancellationReason;
    order.paymentStatus = 'cancelado';
  }

  db.save();

  db.broadcast('order_updated', {
    orderId: order.id,
    displayNumber: order.displayNumber,
    status: order.status,
    updatedAt: order.updatedAt,
  });

  res.json({ order });
});

// Update order payment status
app.patch('/api/staff/orders/:id/payment', authStaff(), (req: Request, res: Response) => {
  const { id } = req.params;
  const { paymentStatus } = req.body;

  if (!['pendente', 'pago', 'cancelado'].includes(paymentStatus)) {
    return res.status(400).json({ error: 'Status de pagamento inválido.' });
  }

  const order = db.getOrders().find((o) => o.id === id);
  if (!order) {
    return res.status(404).json({ error: 'Pedido não encontrado.' });
  }

  order.paymentStatus = paymentStatus;
  order.updatedAt = new Date().toISOString();
  db.save();

  db.broadcast('order_updated', { orderId: order.id, paymentStatus: order.paymentStatus });
  res.json({ order });
});

// -------------------------------------------------------------
// TABLES & COMMANDAS (ATENDIMENTO, ADMIN)
// -------------------------------------------------------------

app.get('/api/staff/tables', authStaff(), (_req: Request, res: Response) => {
  const tables = db.getTables();
  const commandas = db.getCommandas();
  const orders = db.getOrders();

  const enrichedTables = tables.map((t) => {
    const activeCommanda = commandas.find((c) => c.id === t.activeCommandaId && c.status !== 'fechada');
    const tableOrders = activeCommanda ? orders.filter((o) => activeCommanda.orderIds.includes(o.id)) : [];
    return {
      ...t,
      activeCommanda: activeCommanda
        ? {
            ...activeCommanda,
            orders: tableOrders,
          }
        : null,
    };
  });

  res.json({ tables: enrichedTables });
});

// Open or get commanda for a table
app.post('/api/staff/tables/:number/open', authStaff(), (req: Request, res: Response) => {
  const tableNum = parseInt(req.params.number, 10);
  const table = db.getTables().find((t) => t.number === tableNum);
  if (!table) return res.status(404).json({ error: 'Mesa não encontrada.' });

  let commanda = db.getCommandas().find((c) => c.id === table.activeCommandaId && c.status !== 'fechada');
  if (!commanda) {
    commanda = {
      id: `cmd-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      tableNumber: table.number,
      status: 'aberta',
      orderIds: [],
      openedAt: new Date().toISOString(),
      payments: [],
      notes: req.body.notes,
    };
    db.getCommandas().push(commanda);
    table.activeCommandaId = commanda.id;
    table.status = 'ocupada';
    db.save();
    db.broadcast('table_updated', { tableNumber: table.number });
  }

  res.json({ table, commanda });
});

// Record a payment for a commanda
app.post('/api/staff/commandas/:id/payments', authStaff(), (req: Request, res: Response) => {
  const { id } = req.params;
  const { amountInCents, method } = req.body;
  const user = (req as any).user;

  if (!amountInCents || amountInCents <= 0) {
    return res.status(400).json({ error: 'Valor de pagamento inválido.' });
  }
  if (!['pix', 'dinheiro', 'cartao_credito', 'cartao_debito'].includes(method)) {
    return res.status(400).json({ error: 'Forma de pagamento inválida.' });
  }

  const commanda = db.getCommandas().find((c) => c.id === id);
  if (!commanda || commanda.status === 'fechada') {
    return res.status(404).json({ error: 'Comanda não encontrada ou já encerrada.' });
  }

  const newPayment = {
    id: `pay-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    amountInCents: parseInt(amountInCents, 10),
    method: method as PaymentMethod,
    recordedBy: user.name || user.username,
    createdAt: new Date().toISOString(),
  };

  commanda.payments.push(newPayment);
  db.save();

  db.broadcast('table_updated', { tableNumber: commanda.tableNumber });
  res.status(201).json({ commanda, payment: newPayment });
});

// Close commanda and free table
app.post('/api/staff/commandas/:id/close', authStaff(), (req: Request, res: Response) => {
  const { id } = req.params;
  const commanda = db.getCommandas().find((c) => c.id === id);
  if (!commanda) {
    return res.status(404).json({ error: 'Comanda não encontrada.' });
  }

  commanda.status = 'fechada';
  commanda.closedAt = new Date().toISOString();

  // Mark all associated active orders as paid
  const orders = db.getOrders().filter((o) => commanda.orderIds.includes(o.id));
  for (const o of orders) {
    if (o.status !== 'cancelado') {
      o.paymentStatus = 'pago';
    }
  }

  // Free table
  const table = db.getTables().find((t) => t.number === commanda.tableNumber);
  if (table) {
    table.status = 'livre';
    table.activeCommandaId = undefined;
  }

  db.save();
  db.broadcast('table_updated', { tableNumber: commanda.tableNumber });

  res.json({ ok: true, message: `Mesa ${commanda.tableNumber} liberada com sucesso!` });
});

// -------------------------------------------------------------
// ADMIN MANAGEMENT (PRODUCTS, CATEGORIES, CONFIG, USERS, REPORTS)
// -------------------------------------------------------------

// Update store configuration
app.put('/api/admin/config', authStaff(['admin']), (req: Request, res: Response) => {
  const currentConfig = db.getConfig();
  const updatedConfig = { ...currentConfig, ...req.body };
  (db.getData() as any).config = updatedConfig;
  db.save();
  db.broadcast('config_updated', updatedConfig);
  res.json({ config: updatedConfig });
});

// Change Admin Password
app.post('/api/admin/change-password', authStaff(['admin']), (req: Request, res: Response) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: 'Informe a senha atual e a nova senha.' });
  }
  if (typeof newPassword !== 'string' || newPassword.trim().length < 4) {
    return res.status(400).json({ error: 'A nova senha deve ter no mínimo 4 caracteres.' });
  }

  const adminUser = db.getUsers().find((u) => u.username === 'admin');
  if (!adminUser) {
    return res.status(404).json({ error: 'Usuário administrador não encontrado.' });
  }

  if (!db.verifyPassword(adminUser, currentPassword)) {
    return res.status(400).json({ error: 'A senha atual está incorreta.' });
  }

  adminUser.passwordHash = db.hashPassword(newPassword.trim());
  db.save();

  res.json({ ok: true, message: 'Senha do administrador alterada com sucesso!' });
});

// Clear demonstration data
app.post('/api/admin/clear-demo-data', authStaff(['admin']), (_req: Request, res: Response) => {
  const data = db.getData();
  // Filter out demo products
  data.products = data.products.filter((p) => !p.isDemo);
  // Clear any mock orders
  data.orders = data.orders.filter((o) => !o.items.some((i) => i.productName.includes('[DEMO]')));
  db.save();
  res.json({ ok: true, message: 'Dados de demonstração removidos com sucesso!' });
});

// Manage Categories
app.post('/api/admin/categories', authStaff(['admin']), (req: Request, res: Response) => {
  const { name, order } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'Nome da categoria é obrigatório.' });

  const newCat = {
    id: `cat-${Date.now()}`,
    name: name.trim(),
    order: parseInt(order, 10) || db.getCategories().length + 1,
    active: true,
  };
  db.getCategories().push(newCat);
  db.save();
  res.status(201).json({ category: newCat });
});

app.put('/api/admin/categories/:id', authStaff(['admin']), (req: Request, res: Response) => {
  const { id } = req.params;
  const cat = db.getCategories().find((c) => c.id === id);
  if (!cat) return res.status(404).json({ error: 'Categoria não encontrada.' });

  Object.assign(cat, req.body);
  db.save();
  res.json({ category: cat });
});

app.delete('/api/admin/categories/:id', authStaff(['admin']), (req: Request, res: Response) => {
  const { id } = req.params;
  const data = db.getData();
  data.categories = data.categories.filter((c) => c.id !== id);
  db.save();
  res.json({ ok: true });
});

// Manage Products
app.post('/api/admin/products', authStaff(['admin']), (req: Request, res: Response) => {
  const { name, categoryId, basePriceInCents, description, ingredients, variations, addonGroups, imageUrl, available } = req.body;
  if (!name || !categoryId || basePriceInCents === undefined) {
    return res.status(400).json({ error: 'Nome, categoria e preço base são obrigatórios.' });
  }

  const newProduct: MenuItem = {
    id: `prod-${Date.now()}`,
    name: name.trim(),
    categoryId,
    basePriceInCents: parseInt(basePriceInCents, 10),
    description: description || '',
    ingredients: Array.isArray(ingredients) ? ingredients : [],
    variations: variations || [],
    addonGroups: addonGroups || [],
    imageUrl,
    available: available !== undefined ? !!available : true,
  };

  db.getProducts().push(newProduct);
  db.save();
  res.status(201).json({ product: newProduct });
});

app.put('/api/admin/products/:id', authStaff(['admin']), (req: Request, res: Response) => {
  const { id } = req.params;
  const prod = db.getProducts().find((p) => p.id === id);
  if (!prod) return res.status(404).json({ error: 'Produto não encontrado.' });

  Object.assign(prod, req.body);
  db.save();
  res.json({ product: prod });
});

app.delete('/api/admin/products/:id', authStaff(['admin']), (req: Request, res: Response) => {
  const { id } = req.params;
  const data = db.getData();
  data.products = data.products.filter((p) => p.id !== id);
  db.save();
  res.json({ ok: true });
});

// Manage Delivery Areas
app.post('/api/admin/delivery-areas', authStaff(['admin']), (req: Request, res: Response) => {
  const { neighborhood, feeInCents, estimatedMinutes } = req.body;
  if (!neighborhood || feeInCents === undefined) {
    return res.status(400).json({ error: 'Bairro e taxa de entrega são obrigatórios.' });
  }

  const newArea = {
    id: `area-${Date.now()}`,
    neighborhood: neighborhood.trim(),
    feeInCents: parseInt(feeInCents, 10),
    estimatedMinutes: parseInt(estimatedMinutes, 10) || 40,
    active: true,
  };

  db.getDeliveryAreas().push(newArea);
  db.save();
  res.status(201).json({ area: newArea });
});

app.put('/api/admin/delivery-areas/:id', authStaff(['admin']), (req: Request, res: Response) => {
  const { id } = req.params;
  const area = db.getDeliveryAreas().find((a) => a.id === id);
  if (!area) return res.status(404).json({ error: 'Área não encontrada.' });

  Object.assign(area, req.body);
  db.save();
  res.json({ area });
});

app.delete('/api/admin/delivery-areas/:id', authStaff(['admin']), (req: Request, res: Response) => {
  const { id } = req.params;
  const data = db.getData();
  data.deliveryAreas = data.deliveryAreas.filter((a) => a.id !== id);
  db.save();
  res.json({ ok: true });
});

// Manage Staff Users
app.get('/api/admin/users', authStaff(['admin']), (_req: Request, res: Response) => {
  const users = db.getUsers().map((u) => ({
    id: u.id,
    name: u.name,
    username: u.username,
    role: u.role,
    active: u.active,
    createdAt: u.createdAt,
  }));
  res.json({ users });
});

app.post('/api/admin/users', authStaff(['admin']), (req: Request, res: Response) => {
  const { name, username, password, role } = req.body;
  if (!name || !username || !password || !role) {
    return res.status(400).json({ error: 'Preencha todos os campos do usuário.' });
  }

  const existing = db.getUsers().find((u) => u.username.toLowerCase() === username.trim().toLowerCase());
  if (existing) {
    return res.status(400).json({ error: 'Já existe um usuário cadastrado com este login.' });
  }

  const newUser: StaffUser = {
    id: `user-${Date.now()}`,
    name: name.trim(),
    username: username.trim().toLowerCase(),
    role,
    passwordHash: db.hashPassword(password),
    active: true,
    createdAt: new Date().toISOString(),
  };

  db.getUsers().push(newUser);
  db.save();
  res.status(201).json({ user: { id: newUser.id, name: newUser.name, username: newUser.username, role: newUser.role } });
});

app.put('/api/admin/users/:id', authStaff(['admin']), (req: Request, res: Response) => {
  const { id } = req.params;
  const { name, role, active, password } = req.body;
  const user = db.getUsers().find((u) => u.id === id);
  if (!user) return res.status(404).json({ error: 'Usuário não encontrado.' });

  if (name) user.name = name;
  if (role) user.role = role;
  if (active !== undefined) user.active = active;
  if (password && password.trim()) {
    user.passwordHash = db.hashPassword(password);
  }

  db.save();
  res.json({ user: { id: user.id, name: user.name, username: user.username, role: user.role, active: user.active } });
});

// Sales Report & Summary
app.get('/api/admin/reports/sales', authStaff(['admin']), (_req: Request, res: Response) => {
  const orders = db.getOrders();
  const nonCancelled = orders.filter((o) => o.status !== 'cancelado');
  const cancelled = orders.filter((o) => o.status === 'cancelado');

  const totalGrossCents = nonCancelled.reduce((sum, o) => sum + o.totalInCents, 0);
  const totalReceivedCents = nonCancelled.filter((o) => o.paymentStatus === 'pago').reduce((sum, o) => sum + o.totalInCents, 0);
  const totalPendingCents = nonCancelled.filter((o) => o.paymentStatus !== 'pago').reduce((sum, o) => sum + o.totalInCents, 0);

  const byPaymentMethod: Record<PaymentMethod, { count: number; totalInCents: number }> = {
    pix: { count: 0, totalInCents: 0 },
    dinheiro: { count: 0, totalInCents: 0 },
    cartao_credito: { count: 0, totalInCents: 0 },
    cartao_debito: { count: 0, totalInCents: 0 },
  };

  const byOrderType: Record<string, { count: number; totalInCents: number }> = {
    delivery: { count: 0, totalInCents: 0 },
    mesa: { count: 0, totalInCents: 0 },
    balcao: { count: 0, totalInCents: 0 },
  };

  for (const o of nonCancelled) {
    if (byPaymentMethod[o.paymentMethod]) {
      byPaymentMethod[o.paymentMethod].count += 1;
      byPaymentMethod[o.paymentMethod].totalInCents += o.totalInCents;
    }
    if (byOrderType[o.type]) {
      byOrderType[o.type].count += 1;
      byOrderType[o.type].totalInCents += o.totalInCents;
    }
  }

  res.json({
    totalOrdersCount: orders.length,
    completedOrdersCount: nonCancelled.length,
    cancelledOrdersCount: cancelled.length,
    totalGrossCents,
    totalReceivedCents,
    totalPendingCents,
    averageTicketCents: nonCancelled.length > 0 ? Math.round(totalGrossCents / nonCancelled.length) : 0,
    byPaymentMethod,
    byOrderType,
  });
});

// -------------------------------------------------------------
// VITE DEV SERVER OR STATIC ASSETS
// -------------------------------------------------------------

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer } = await import('vite');
    const vite = await createServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`DUDU LANCHES Server rodando na porta ${PORT}`);
  });
}

startServer();
